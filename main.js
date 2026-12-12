const { app, BrowserWindow, ipcMain, dialog, shell, Menu, globalShortcut } = require('electron');
const path = require('path');
const fs = require('fs').promises;
const fsSync = require('fs');
const { spawn } = require('child_process');
const { parseFile } = require('music-metadata');
const Database = require('./database.js');
const LyricsManager = require('./lyrics.js');
const ToolsManager = require('./tools-manager.js');

// 统一的浏览器 UA（站点风控需要）
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// Chromium 的原生窗口遮挡跟踪会把置顶的透明歌词窗口误判为"被遮挡"而停止
// 绘制，DWM 随后用白色填充整个内容区（主窗口最小化时必现）。官方文档明确
// 该特性误判时症状即白屏，须在 app ready 之前禁用
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

class BiliMusicPlayer {
    constructor() {
        this.mainWindow = null;
        this.lyricsWindow = null;
        this.pendingDesktopLyric = '♪ 暂无歌词 ♪';
        this.database = new Database();
        this.isQuitting = false;
        
        // 设置应用路径 - 使用用户数据目录而不是应用目录
        const userDataPath = app.getPath('userData');
        this.musicDir = path.join(userDataPath, 'music');
        this.tempDir = path.join(userDataPath, 'temp_downloads');
        this.thumbnailsDir = path.join(userDataPath, 'thumbnails');
        this.lyricsDir = path.join(userDataPath, 'lyrics');
        
        // 初始化歌词管理器，传入正确的路径和工具管理器（解析 yt-dlp 路径）
        this.toolsManager = new ToolsManager();
        this.lyricsManager = new LyricsManager(this.lyricsDir, this.tempDir, this.toolsManager,
            (url) => this.getNetworkArgs(url));


        // 下载进程追踪（用于取消下载）
        this.downloadProcesses = new Set();
        this.downloadCancelRequested = false;
        this.downloadInProgress = false; // 单任务锁：同时只允许一个下载任务

        // 隐私模式（老板键）
        this.privacyActive = false;
        this.privacyKeepAudio = false;   // 当前隐私会话是否保持播放（audio_only 模式）
        this.privacyMinimize = false;    // 当前隐私会话是否最小化窗口
        this.lyricsWindowWasVisible = false; // 进入隐私模式时桌面歌词窗口是否可见
        // 隐私动作定义（键位绑定与标题栏按钮共用）
        // 顺序即设置面板展示顺序：从常规到极端（暂停系 → 继续播放 → 退出垫底）
        this.privacyActions = {
            overlay: '暂停并全屏遮罩',
            overlay_minimize: '暂停、遮罩并最小化窗口',
            audio_only: '继续播放，只遮住屏幕（戴耳机时用）',
            quit: '直接退出应用'
        };
        this.privacySettings = {
            enabled: true,
            // 每种动作独立键位（空串 = 不绑定），可任意组合
            keys: {
                overlay: 'F9',
                overlay_minimize: '',
                audio_only: '',
                quit: ''
            },
            toolbarAction: 'overlay' // 标题栏隐私按钮的动作
        };
        
        console.log('音乐目录:', this.musicDir);
        console.log('临时目录:', this.tempDir);
        console.log('缩略图目录:', this.thumbnailsDir);
        console.log('歌词目录:', this.lyricsDir);
        
        this.initializeApp();
    }

    // 初始化应用
    initializeApp() {
        app.whenReady().then(async () => {
            // 禁用默认菜单栏
            Menu.setApplicationMenu(null);
            
            // 数据库先于目录初始化：音乐目录可能配置在数据库设置里（自定义存储位置）
            await this.database.initialize();
            await this.ensureDirectories();

            // ⚠️ IPC 必须先于窗口创建注册：createMainWindow 加载页面是异步的，
            // 若渲染进程先跑起来而 handler 未注册，所有 invoke 报 "No handler registered"，
            // 初始化中断在事件绑定之前 → 全按钮无响应（含自绘关闭按钮）。
            // 曾因 setupTools 的 await（校验大工具文件耗时）插在中间，打包版必现、dev 不复现
            this.setupIPC();

            this.createMainWindow();

            // 工具检查放在 IPC 与窗口之后：仅影响下载/转写功能可用性，不阻塞任何 IPC
            await this.setupTools();

            await this.initPrivacy();
            this.scheduleUpdateCheck();

            app.on('activate', () => {
                if (BrowserWindow.getAllWindows().length === 0) {
                    this.createMainWindow();
                }
            });
        });

        app.on('window-all-closed', () => {
            if (process.platform !== 'darwin') {
                this.isQuitting = true;
                
                // 强制关闭歌词窗口
                if (this.lyricsWindow && !this.lyricsWindow.isDestroyed()) {
                    this.lyricsWindow.destroy();
                    this.lyricsWindow = null;
                }
                
                this.cleanup().then(() => {
                    app.quit();
                }).catch((error) => {
                    console.error('清理失败，强制退出:', error);
                    // 强制关闭所有窗口
                    BrowserWindow.getAllWindows().forEach(window => {
                        if (!window.isDestroyed()) {
                            window.destroy();
                        }
                    });
                    app.quit();
                });
            }
        });

        app.on('before-quit', async (event) => {
            if (!this.isQuitting) {
                event.preventDefault();
                this.isQuitting = true;
                
                try {
                    // 强制关闭歌词窗口
                    if (this.lyricsWindow && !this.lyricsWindow.isDestroyed()) {
                        this.lyricsWindow.destroy();
                        this.lyricsWindow = null;
                    }
                    
                    await this.cleanup();
                    app.quit();
                } catch (error) {
                    console.error('清理失败，强制退出:', error);
                    // 强制关闭所有窗口
                    BrowserWindow.getAllWindows().forEach(window => {
                        if (!window.isDestroyed()) {
                            window.destroy();
                        }
                    });
                    app.quit();
                }
            }
        });

        // 处理强制退出
        app.on('will-quit', () => {
            // 注销所有全局快捷键（老板键）
            try { globalShortcut.unregisterAll(); } catch (e) { /* 忽略 */ }
            console.log('应用正在退出...');
        });
    }

    // ==================== 隐私模式（老板键） ====================

    // 初始化隐私模式：加载设置（含旧格式迁移）并注册全局快捷键
    async initPrivacy() {
        try {
            const saved = await this.database.getSetting('privacy_settings', null);
            if (saved && typeof saved === 'object') {
                this.privacySettings = { ...this.privacySettings, ...saved };
                // 旧格式迁移：{accelerator, action} → keys 多键位格式
                if (!this.privacySettings.keys && this.privacySettings.accelerator) {
                    const action = this.privacySettings.action || 'overlay';
                    this.privacySettings.keys = { overlay: '', overlay_minimize: '', audio_only: '', quit: '' };
                    this.privacySettings.keys[action] = this.privacySettings.accelerator;
                    delete this.privacySettings.accelerator;
                    delete this.privacySettings.action;
                    console.log('隐私设置已迁移为多键位格式');
                }
                if (!this.privacySettings.keys) {
                    this.privacySettings.keys = { overlay: 'F9', overlay_minimize: '', audio_only: '', quit: '' };
                }

                // 清掉旧格式残留字段（{accelerator, action} 单键位时代），
                // 避免和新 keys 结构混存造成误读。键位本身不强制：裸键也好
                // 组合键也好是用户的选择，后果由录制时的警告提示告知
                if ('accelerator' in this.privacySettings || 'action' in this.privacySettings) {
                    delete this.privacySettings.accelerator;
                    delete this.privacySettings.action;
                    await this.database.setSetting('privacy_settings', this.privacySettings);
                    console.log('隐私设置旧格式残留字段已清理');
                }
            }

            this.applyPrivacyShortcuts();
        } catch (error) {
            console.error('初始化隐私模式失败:', error);
        }
    }

    // 注册/重新注册全部老板键（每个动作独立键位，空 = 不绑定）
    applyPrivacyShortcuts() {        try {
            try { globalShortcut.unregisterAll(); } catch (e) { /* 忽略 */ }

            if (!this.privacySettings.enabled) {
                return true;
            }

            const keys = this.privacySettings.keys || {};
            let allOk = true;

            for (const [action, accelerator] of Object.entries(keys)) {
                if (!accelerator || typeof accelerator !== 'string' || !accelerator.trim()) continue;
                const ok = globalShortcut.register(accelerator.trim(), () => this.triggerPrivacy(action));
                if (!ok) {
                    allOk = false;
                    console.warn(`老板键 ${accelerator}（${this.privacyActions[action] || action}）注册失败`);
                    if (this.mainWindow) {
                        this.mainWindow.webContents.send('privacy-shortcut-error', {
                            message: `快捷键 ${accelerator.trim()} 注册失败（可能被其他程序占用），请在设置中修改`
                        });
                    }
                }
            }

            return allOk;
        } catch (error) {
            console.error('注册老板键失败:', error);
            return false;
        }
    }

    // 校验并规范化隐私设置
    normalizePrivacySettings(settings) {
        if (!settings || typeof settings !== 'object') return null;

        const normalized = { ...this.privacySettings, ...settings };
        normalized.enabled = !!normalized.enabled;
        normalized.toolbarAction = this.privacyActions[normalized.toolbarAction] ? normalized.toolbarAction : 'overlay';

        // 键位：只保留合法动作，去重（同一键不能绑两个动作，先到先得）
        const rawKeys = normalized.keys || {};
        normalized.keys = { overlay: '', overlay_minimize: '', audio_only: '', quit: '' };
        const used = new Set();
        for (const action of Object.keys(normalized.keys)) {
            let acc = (rawKeys[action] || '').trim();
            if (acc && !used.has(acc.toLowerCase())) {
                normalized.keys[action] = acc;
                used.add(acc.toLowerCase());
            }
        }
        return normalized;
    }

    // 触发隐私动作（老板键 / 标题栏按钮统一入口）
    triggerPrivacy(action) {
        // 遮罩状态下再按任一遮罩类老板键 = 恢复界面
        if (this.privacyActive) {
            this.privacyActive = false;
            this.applyPrivacyState();
            return;
        }

        switch (action) {
            case 'quit':
                console.log('隐私动作：直接退出应用');
                this.isQuitting = true;
                app.quit();
                return;
            case 'audio_only':
                this.privacyActive = true;
                this.privacyKeepAudio = true;   // 继续播放
                this.privacyMinimize = false;
                break;
            case 'overlay_minimize':
                this.privacyActive = true;
                this.privacyKeepAudio = false;  // 暂停
                this.privacyMinimize = true;
                break;
            case 'overlay':
            default:
                this.privacyActive = true;
                this.privacyKeepAudio = false;  // 暂停
                this.privacyMinimize = false;
                break;
        }

        this.applyPrivacyState();
    }

    // 应用隐私状态到所有窗口
    applyPrivacyState() {
        const active = this.privacyActive;
        const keepAudio = active && this.privacyKeepAudio;

        // 提示文字用第一个绑定的遮罩类键位
        let hintAccelerator = null;
        if (this.privacySettings.enabled) {
            const keys = this.privacySettings.keys || {};
            for (const k of ['overlay', 'overlay_minimize', 'audio_only']) {
                if (keys[k]) { hintAccelerator = keys[k]; break; }
            }
        }

        // 主窗口：通知渲染进程（暂停播放 + 全屏遮罩），附带键位用于显示退出提示
        if (this.mainWindow && !this.mainWindow.isDestroyed()) {
            this.mainWindow.webContents.send('privacy-state-changed', {
                active,
                keepAudio,
                accelerator: hintAccelerator
            });
        }

        // 桌面歌词窗口：进入隐私时隐藏，退出时恢复
        if (active) {
            this.lyricsWindowWasVisible = !!(
                this.lyricsWindow && !this.lyricsWindow.isDestroyed() && this.lyricsWindow.isVisible()
            );
            if (this.lyricsWindow && !this.lyricsWindow.isDestroyed() && this.lyricsWindow.isVisible()) {
                this.lyricsWindow.hide();
            }
        } else if (this.lyricsWindow && !this.lyricsWindow.isDestroyed() && this.lyricsWindowWasVisible) {
            this.lyricsWindow.show();
            this.lyricsWindowWasVisible = false;
        }

        // 触发动作选择最小化
        if (active && this.privacyMinimize && this.mainWindow && !this.mainWindow.isDestroyed()) {
            this.mainWindow.minimize();
        }
    }
    
    // 设置工具
    async setupTools() {
        try {
            console.log('开始设置工具...');
            
            // 首先进行二进制文件验证
            const binaryValidation = await this.validateBinaries();
            if (binaryValidation.hasIssues) {
                console.warn('发现二进制文件问题:', binaryValidation.issues);
                // 发送到渲染进程显示警告
                if (this.mainWindow) {
                    this.mainWindow.webContents.send('binary-validation-warning', binaryValidation);
                }
            }
            
            const results = await this.toolsManager.setupTools((tool, progress, downloaded, total) => {
                console.log(`${tool} 下载进度: ${progress.toFixed(1)}% (${downloaded}/${total})`);
                
                // 可以发送进度到渲染进程
                if (this.mainWindow) {
                    this.mainWindow.webContents.send('tool-download-progress', {
                        tool,
                        progress,
                        downloaded,
                        total
                    });
                }
            });
            
            console.log('工具设置结果:', results);
            
            // 检查是否有失败的工具
            const failedTools = Object.entries(results)
                .filter(([tool, status]) => status === 'failed')
                .map(([tool]) => tool);
            
            if (failedTools.length > 0) {
                console.warn(`以下工具设置失败: ${failedTools.join(', ')}`);
                
                // 对失败的工具进行诊断
                for (const tool of failedTools) {
                    const diagnosis = await this.toolsManager.diagnoseToolStatus(tool);
                    console.error(`${tool} 诊断结果:`, diagnosis);
                    
                    // 发送诊断结果到渲染进程
                    if (this.mainWindow) {
                        this.mainWindow.webContents.send('tool-diagnosis', { tool, diagnosis });
                    }
                }
                
                // 如果ffmpeg设置失败，显示特殊错误
                if (failedTools.includes('ffmpeg')) {
                    const errorMessage = 'ffmpeg工具不可用。请打开"检查控制台"并点击"强制重新下载工具"按钮，然后重试。';
                    console.error(errorMessage);
                    
                    if (this.mainWindow) {
                        this.mainWindow.webContents.send('ffmpeg-error', { message: errorMessage });
                    }
                }
            }
            
            // 发送工具设置完成事件
            if (this.mainWindow) {
                this.mainWindow.webContents.send('tools-setup-complete', results);
            }
            
        } catch (error) {
            console.error('设置工具失败:', error);
            
            // 发送错误到渲染进程
            if (this.mainWindow) {
                this.mainWindow.webContents.send('tools-setup-error', {
                    error: error.message,
                    stack: error.stack
                });
            }
        }
    }

    // 验证二进制文件
    async validateBinaries() {
        const validation = {
            hasIssues: false,
            issues: [],
            recommendations: [],
            binaries: {}
        };
        
        try {
            const binaries = ['ffmpeg', 'ffprobe'];
            
            for (const binary of binaries) {
                const binaryInfo = {
                    name: binary,
                    available: false,
                    path: null,
                    size: 0,
                    source: null // 'app', 'user', 'system'
                };
                
                try {
                    // 检查应用bin目录
                    const paths = this.toolsManager.getToolPath(binary);
                    if (paths) {
                        try {
                            await fs.access(paths.app);
                            const stats = await fs.stat(paths.app);
                            
                            if (stats.size > 1024 * 1024) { // 大于1MB才认为是有效的
                                binaryInfo.available = true;
                                binaryInfo.path = paths.app;
                                binaryInfo.size = stats.size;
                                binaryInfo.source = 'app';
                            } else {
                                validation.hasIssues = true;
                                validation.issues.push(`应用bin目录中的${binary}文件大小异常: ${stats.size} bytes`);
                            }
                        } catch (error) {
                            // 应用bin目录中没有，这是正常的
                        }
                    }
                    
                    // 如果应用bin目录中没有，检查用户bin目录
                    if (!binaryInfo.available) {
                        const userToolPath = await this.toolsManager.getAvailableToolPath(binary);
                        if (userToolPath) {
                            const stats = await fs.stat(userToolPath);
                            binaryInfo.available = true;
                            binaryInfo.path = userToolPath;
                            binaryInfo.size = stats.size;
                            binaryInfo.source = 'user';
                        }
                    }
                    
                    // 最后检查系统工具
                    if (!binaryInfo.available) {
                        if (await this.toolsManager.isSystemToolAvailable(binary)) {
                            binaryInfo.available = true;
                            binaryInfo.path = binary;
                            binaryInfo.source = 'system';
                        }
                    }
                    
                    if (!binaryInfo.available) {
                        validation.hasIssues = true;
                        validation.issues.push(`${binary}工具不可用`);
                        validation.recommendations.push(`需要下载${binary}工具`);
                    }
                    
                } catch (error) {
                    validation.hasIssues = true;
                    validation.issues.push(`检查${binary}时出错: ${error.message}`);
                }
                
                validation.binaries[binary] = binaryInfo;
            }
            
            return validation;
            
        } catch (error) {
            validation.hasIssues = true;
            validation.issues.push(`二进制文件验证过程中出错: ${error.message}`);
            return validation;
        }
    }

    // 确保目录存在
    async ensureDirectories() {
        try {
            // 音乐目录支持用户自定义（存设置里），默认在用户数据目录
            const customMusicDir = await this.database.getSetting('music_dir', '');
            if (customMusicDir && typeof customMusicDir === 'string' && customMusicDir.trim()) {
                this.musicDir = customMusicDir.trim();
            }

            await fs.mkdir(this.musicDir, { recursive: true });
            await fs.mkdir(this.tempDir, { recursive: true });
            await fs.mkdir(this.thumbnailsDir, { recursive: true });
            await fs.mkdir(this.lyricsDir, { recursive: true });

            // 迁移现有数据
            await this.migrateExistingData();

            console.log('目录初始化完成，音乐目录:', this.musicDir);
        } catch (error) {
            console.error('目录初始化失败:', error);
        }
    }

    // 迁移现有数据
    async migrateExistingData() {
        try {
            console.log('开始检查数据迁移...');
            
            // 检查应用目录中是否有现有的音乐文件
            const oldMusicDir = path.join(__dirname, 'music');
            const oldThumbnailsDir = path.join(__dirname, 'thumbnails');
            const oldLyricsDir = path.join(__dirname, 'lyrics');
            
            // 迁移音乐文件
            if (fsSync.existsSync(oldMusicDir)) {
                console.log('发现现有音乐文件，开始迁移...');
                await this.copyDirectoryIfNotExists(oldMusicDir, this.musicDir);
            }
            
            // 迁移缩略图
            if (fsSync.existsSync(oldThumbnailsDir)) {
                console.log('发现现有缩略图，开始迁移...');
                await this.copyDirectoryIfNotExists(oldThumbnailsDir, this.thumbnailsDir);
            }
            
            // 迁移歌词文件
            if (fsSync.existsSync(oldLyricsDir)) {
                console.log('发现现有歌词文件，开始迁移...');
                await this.copyDirectoryIfNotExists(oldLyricsDir, this.lyricsDir);
            }
            
            console.log('数据迁移检查完成');
        } catch (error) {
            console.error('数据迁移失败:', error);
            // 继续执行，不阻止应用启动
        }
    }

    // 复制目录（如果目标不存在）
    async copyDirectoryIfNotExists(srcDir, destDir) {
        try {
            // 确保目标目录存在
            await fs.mkdir(destDir, { recursive: true });
            
            const files = await fs.readdir(srcDir);
            let copiedCount = 0;
            
            for (const file of files) {
                const srcFile = path.join(srcDir, file);
                const destFile = path.join(destDir, file);
                
                // 如果目标文件不存在，则复制
                if (!await this.fileExists(destFile)) {
                    const stat = await fs.stat(srcFile);
                    if (stat.isFile()) {
                        await fs.copyFile(srcFile, destFile);
                        copiedCount++;
                    }
                }
            }
            
            if (copiedCount > 0) {
                console.log(`迁移了 ${copiedCount} 个文件从 ${srcDir} 到 ${destDir}`);
            }
        } catch (error) {
            console.log(`复制目录失败: ${error.message}`);
        }
    }

    // 创建主窗口
    createMainWindow() {
        this.mainWindow = new BrowserWindow({
            width: 1200,
            height: 800,
            minWidth: 800,
            minHeight: 600,
            frame: false, // 无系统标题栏（应用自绘标题栏，避免出现两排窗口控制按钮和白边）
            // Windows 下 thickFrame 默认为 true，保留系统阴影与边缘拖拽调整大小
            webPreferences: {
                nodeIntegration: false,
                contextIsolation: true,
                preload: path.join(__dirname, 'preload.js'),
                // 桌面歌词的同步循环跑在主窗口渲染进程：不关后台节流的话，
                // 最小化/失焦时定时器被降频，桌面歌词会卡顿滞留
                backgroundThrottling: false
            },
            title: 'Sakura Echo - 声织四季，瓣落成音',
            show: false,
            backgroundColor: '#0e1014' // 防止启动瞬间白闪（与深色主题背景一致）
        });

        // 加载HTML文件
        this.mainWindow.loadFile('index.html');

        // 窗口准备显示时显示
        this.mainWindow.once('ready-to-show', () => {
            this.mainWindow.show();
        });

        // 窗口关闭时
        this.mainWindow.on('closed', () => {
            this.mainWindow = null;
            // 关闭歌词窗口
            if (this.lyricsWindow && !this.lyricsWindow.isDestroyed()) {
                this.lyricsWindow.destroy();
                this.lyricsWindow = null;
            }
        });

        // 开发环境下打开开发者工具
        if (process.env.NODE_ENV === 'development') {
            this.mainWindow.webContents.openDevTools();
        }
    }

    // 创建桌面歌词窗口
    createLyricsWindow() {
        if (this.lyricsWindow) {
            this.lyricsWindow.focus();
            return;
        }

        this.lyricsWindow = new BrowserWindow({
            width: 820,
            height: 112,
            frame: false,
            transparent: true,
            // 透明窗口必须给透明背景色；Win11 圆角会给透明窗口画边框
            backgroundColor: '#00000000',
            roundedCorners: false,
            alwaysOnTop: true,
            webPreferences: {
                nodeIntegration: false,
                contextIsolation: true,
                preload: path.join(__dirname, 'preload.js'),
                // 失焦/最小化主窗口时不节流（歌词推送在主窗口渲染进程）
                backgroundThrottling: false
            },
            skipTaskbar: true
        });
        // 置顶层级取 screen-saver，压过普通置顶窗口（歌词窗口常驻置顶，不再作为锁的语义）
        this.lyricsWindow.setAlwaysOnTop(true, 'screen-saver');
        // 锁 = 鼠标穿透：默认未锁定（可拖动定位）；pointerOnStrip 记录指针
        // 是否在右侧按钮条上，穿透态下只有按钮条悬停时临时恢复交互
        this.lyricsLocked = false;
        this.lyricsPointerOnStrip = false;

        // 白框根因：Electron 35.5.0~37 携带的 Chromium 补丁在窗口失活时错误
        // 应用背景材质，给无框透明窗口画出白色非客户区（electron/electron#47946，
        // 上游修复 PR #47386 随 Electron 38 发布，未 backport 到 37），已通过
        // 升级 Electron 解决。此处再把 DWM 边框色设为 NONE 兜底，防止 DWM 给
        // 无框窗口描边。此前拦截 WM_NCACTIVATE/WM_NCPAINT 的钩子实测无效，
        // 且会吞掉消息阻断系统的自愈重绘，已移除
        if (process.platform === 'win32') {
            this.removeLyricsWindowDwmBorder();
        }

        // 加载歌词窗口HTML（桌面悬浮歌词：半透明胶囊底 + 换行过渡动画）
        const lyricsHtml = `
            <!DOCTYPE html>
            <html>
            <head>
                <meta charset="utf-8">
                <!-- 空 title：页面无 title 时 Electron 会拿应用名当窗口标题，
                     失焦/Alt+Tab 时在窗口顶部渲染出"软件名字" -->
                <title></title>
                <style>
                    /* 显式置透明：html/body 默认白底会在透明窗口上渲染出白块 */
                    html, body {
                        background: rgba(0, 0, 0, 0) !important;
                        overflow: hidden;
                    }
                    body {
                        margin: 0;
                        padding: 8px 30px 10px;
                        font-family: "Segoe UI", "Microsoft YaHei", Arial, sans-serif;
                        color: white;
                        text-align: center;
                        user-select: none;
                        position: relative;
                    }
                    /* 半透明胶囊底：文字以外区域也有像素 alpha（Windows 透明窗口按
                       像素命中点击，全透明区域会穿透导致拖不动），并保证任意桌面
                       壁纸上可读。不用 backdrop-filter——Chromium 在 Windows 透明
                       窗口上不支持，失焦时磨砂区退化成白块 */
                    .lyrics-container {
                        -webkit-app-region: drag;
                        cursor: move;
                        background: rgba(15, 18, 28, 0.72);
                        border: 1px solid rgba(255, 255, 255, 0.14);
                        border-radius: 16px;
                        padding: 8px 56px 10px 24px;
                    }
                    .lyrics {
                        font-size: 26px;
                        font-weight: 600;
                        line-height: 1.45;
                        text-shadow:
                            0 1px 3px rgba(0,0,0,0.9),
                            0 0 2px rgba(0,0,0,0.7);
                        white-space: nowrap;
                        overflow: hidden;
                        text-overflow: ellipsis;
                    }
                    .lyrics-next {
                        font-size: 16px;
                        line-height: 1.4;
                        margin-top: 4px;
                        color: rgba(255,255,255,0.75);
                        text-shadow: 0 1px 2px rgba(0,0,0,0.8);
                        white-space: nowrap;
                        overflow: hidden;
                        text-overflow: ellipsis;
                    }
                    /* 换行过渡：由注入脚本在文本变化时重启此动画 */
                    @keyframes lyric-swap {
                        from { opacity: 0.15; transform: translateY(7px); }
                        to { opacity: 1; transform: none; }
                    }
                    .lyric-swap {
                        animation: lyric-swap 0.38s ease-out;
                    }
                    @keyframes lyric-swap-next {
                        from { opacity: 0; transform: translateY(5px); }
                        to { opacity: 1; transform: none; }
                    }
                    .lyric-swap-next {
                        animation: lyric-swap-next 0.38s ease-out 0.06s backwards;
                    }
                    /* 右侧控制条：锁 + 关闭按钮的统一容器。穿透态下靠 mouseenter
                       通知主进程临时恢复交互，是穿透时唯一的可操作区 */
                    .control-strip {
                        -webkit-app-region: no-drag;
                        position: absolute;
                        top: 0;
                        right: 0;
                        height: 100%;
                        width: 76px;
                        display: flex;
                        align-items: center;
                        justify-content: center;
                        gap: 4px;
                    }
                    .win-btn {
                        width: 28px;
                        height: 28px;
                        border-radius: 50%;
                        background: transparent;
                        border: none;
                        color: rgba(255,255,255,0.55);
                        cursor: pointer;
                        display: flex;
                        align-items: center;
                        justify-content: center;
                        transition: background 0.15s ease, color 0.15s ease, box-shadow 0.15s ease, opacity 0.15s ease;
                    }
                    .win-btn:hover {
                        background: rgba(255,255,255,0.16);
                        color: rgba(255,255,255,0.95);
                    }
                    /* 锁定（穿透）态：胶囊变淡提示"幽灵模式"，按钮微隐，
                       指针进入控制条时点亮 */
                    body.locked #lyrics-container {
                        background: rgba(15, 18, 28, 0.5);
                        border-color: rgba(255,255,255,0.08);
                        cursor: default;
                    }
                    body.locked .win-btn { opacity: 0.4; }
                    .control-strip:hover .win-btn { opacity: 1; }
                    .lock-btn.locked {
                        color: rgba(255, 194, 209, 0.95);
                        filter: drop-shadow(0 0 5px rgba(255, 160, 185, 0.55));
                    }
                    .lock-btn.locked:hover {
                        background: rgba(255, 160, 185, 0.18);
                    }
                    .lock-btn .shackle-open { display: none; }
                    .lock-btn:not(.locked) .shackle-closed { display: none; }
                    .lock-btn:not(.locked) .shackle-open { display: block; }
                    .close-btn:hover {
                        background: rgba(220,60,60,0.85);
                        color: #fff;
                    }
                </style>
            </head>
            <body>
                <div class="lyrics-container" id="lyrics-container">
                    <div class="lyrics" id="lyrics-text">♪ 暂无歌词 ♪</div>
                    <div class="lyrics-next" id="lyrics-next"></div>
                </div>
                <div class="control-strip" id="control-strip">
                    <button class="win-btn lock-btn" id="lock-btn" title="锁定歌词：鼠标穿透，防止工作时误触">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <rect x="4" y="11" width="16" height="10" rx="2.5"></rect>
                            <path class="shackle-closed" d="M8 11V7a4 4 0 0 1 8 0v4"></path>
                            <path class="shackle-open" d="M8 11V7a4 4 0 0 1 7.6-1.7"></path>
                        </svg>
                    </button>
                    <button class="win-btn close-btn" id="close-btn" title="关闭桌面歌词">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
                            <line x1="18" y1="6" x2="6" y2="18"></line>
                            <line x1="6" y1="6" x2="18" y2="18"></line>
                        </svg>
                    </button>
                </div>
                <script>
                    // 注意：contextIsolation 环境下没有 require，必须使用 preload 暴露的 API
                    const lyricsAPI = window.electronAPI ? window.electronAPI.desktopLyrics : null;

                    // 穿透锁定切换 + 状态回推同步按钮/整窗外观
                    const lockBtn = document.getElementById('lock-btn');
                    lockBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        if (lyricsAPI) lyricsAPI.toggleLock();
                    });
                    if (lyricsAPI && lyricsAPI.onLockChanged) {
                        lyricsAPI.onLockChanged((locked) => {
                            lockBtn.classList.toggle('locked', !!locked);
                            document.body.classList.toggle('locked', !!locked);
                            lockBtn.title = locked ? '已锁定：鼠标穿透歌词（悬停右侧按钮区可操作）' : '锁定歌词：鼠标穿透，防止工作时误触';
                        });
                    }

                    // 指针进出控制条：穿透态下只有这块区域临时恢复交互，
                    // 主进程据此计算 setIgnoreMouseEvents 的实际开关
                    const strip = document.getElementById('control-strip');
                    strip.addEventListener('mouseenter', () => {
                        if (lyricsAPI && lyricsAPI.sendHover) lyricsAPI.sendHover(true);
                    });
                    strip.addEventListener('mouseleave', () => {
                        if (lyricsAPI && lyricsAPI.sendHover) lyricsAPI.sendHover(false);
                    });

                    // 关闭按钮事件
                    document.getElementById('close-btn').addEventListener('click', (e) => {
                        e.stopPropagation();
                        if (lyricsAPI) lyricsAPI.close();
                    });

                </script>
            </body>
            </html>
        `;
        // HTML 里的 %（如 CSS 的 50%）、# 等是 URL 保留字符，必须 percent-encode
        // 后再拼 data URL——曾因裸拼被 URL 解析器截断，整页空白：无按钮、
        // 不可拖动、只剩系统画的白框
        this.lyricsWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(lyricsHtml));

        // 新窗口加载完成后再写入缓存内容。此前在 loadURL 尚未完成时执行脚本，
        // 首次打开桌面歌词会丢失更新并一直显示默认文案。
        this.lyricsWindow.webContents.once('did-finish-load', () => {
            this.updateLyricsWindowText(this.pendingDesktopLyric);
        });

        // 窗口关闭时
        this.lyricsWindow.on('closed', () => {
            this.lyricsWindow = null;
            this.lyricsLocked = false;
            this.lyricsPointerOnStrip = false;
            // 通知渲染端同步「词」按钮三态（用户直接点窗口 × 关闭的场景）
            if (this.mainWindow && !this.mainWindow.isDestroyed()) {
                this.mainWindow.webContents.send('lyrics-window-visibility', false);
            }
        });
    }

    // 计算并应用歌词窗口的鼠标穿透：锁定且指针不在控制条上时整体穿透
    // （事件直达底层应用），其余情况正常交互。forward:true 让穿透态下
    // mousemove 仍送达渲染进程，控制条才有机会通过 hover 恢复交互
    applyLyricsMousePass() {
        if (!this.lyricsWindow || this.lyricsWindow.isDestroyed()) return;
        const pass = this.lyricsLocked && !this.lyricsPointerOnStrip;
        try {
            this.lyricsWindow.setIgnoreMouseEvents(pass, { forward: true });
        } catch (e) {
            console.warn('设置歌词鼠标穿透失败:', e.message);
        }
    }

    // DWMWA_BORDER_COLOR(34) 设为 COLOR_NONE(-2)：Win11 可能给无框窗口
    // （roundedCorners:false）描一圈 DWM 边框，透明窗口上失活时尤其显眼。
    // 该属性一次设置持久生效，fire-and-forget 不阻塞开窗
    removeLyricsWindowDwmBorder() {
        if (!this.lyricsWindow || this.lyricsWindow.isDestroyed()) return;
        const buf = this.lyricsWindow.getNativeWindowHandle();
        const hwnd = buf.length === 8 ? buf.readBigUInt64LE(0).toString() : String(buf.readUInt32LE(0));
        const script = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Dwm {
  [DllImport(\\"dwmapi.dll\\")]
  public static extern int DwmSetWindowAttribute(IntPtr h, int a, ref int v, int s);
}
"@
$v = -2
[Dwm]::DwmSetWindowAttribute([IntPtr]::new([Int64]::Parse("${hwnd}")), 34, [ref]$v, 4)`;
        try {
            const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
                { windowsHide: true, stdio: 'ignore' });
            p.on('error', () => {});
        } catch (e) { /* 兜底手段，失败不影响功能 */ }
    }

    // 显示歌词窗口
    async showLyricsWindow(lyrics = null) {
        try {
            // 有新内容用新的；没传则保留渲染端最后推送的缓存。开窗瞬间把
            // 缓存重置成占位文案、而渲染端去重缓存又判定"内容未变"不重推，
            // 窗口就会一直停在"暂无歌词"（用户报告的"歌词卡住"根源之一）
            if (typeof lyrics === 'string' && lyrics.trim()) {
                this.pendingDesktopLyric = lyrics;
            } else if (!this.pendingDesktopLyric) {
                this.pendingDesktopLyric = '♪ 暂无歌词 ♪';
            }
            if (!this.lyricsWindow) {
                this.createLyricsWindow();
            }
            
            // 显示窗口
            this.lyricsWindow.show();
            this.lyricsWindow.focus();
            
            await this.updateLyricsWindowText(this.pendingDesktopLyric);
            
            return { success: true };
        } catch (error) {
            console.error('显示歌词窗口失败:', error);
            return { success: false, error: error.message };
        }
    }

    async updateLyricsWindowText(payload) {
        // payload: { current, next }（双行）；兼容旧字符串调用（只更当前行）
        const obj = typeof payload === 'string' ? { current: payload, next: '' } : (payload || {});
        const current = (typeof obj.current === 'string' && obj.current.trim()) ? obj.current : '♪ 暂无歌词 ♪';
        const next = typeof obj.next === 'string' ? obj.next.trim() : '';
        this.pendingDesktopLyric = { current, next };
        if (!this.lyricsWindow || this.lyricsWindow.isDestroyed() || this.lyricsWindow.webContents.isLoading()) {
            return { success: true, pending: true };
        }
        try {
            // JSON 序列化避免歌词中的反引号、反斜杠和换行破坏注入脚本。
            // 必须包 IIFE：脚本在同一窗口上下文反复求值，顶层 const 会在
            // 第二次执行时抛 "already been declared"，导致桌面歌词只在
            // 开窗后更新一次就冻结（表现为"手动开关一次才更新一次"）。
            // 文本变化时才写 DOM 并重启换行动画（reflow 重置 animation）。
            await this.lyricsWindow.webContents.executeJavaScript(`
                (() => {
                    const setWithSwap = (id, text, cls) => {
                        const el = document.getElementById(id);
                        if (!el || el.textContent === text) return;
                        el.textContent = text;
                        el.classList.remove(cls);
                        void el.offsetWidth;
                        el.classList.add(cls);
                    };
                    setWithSwap('lyrics-text', ${JSON.stringify(current)}, 'lyric-swap');
                    setWithSwap('lyrics-next', ${JSON.stringify(next)}, 'lyric-swap-next');
                })();
                'ok'
            `);
            return { success: true };
        } catch (error) {
            console.error('更新歌词窗口失败:', error);
            return { success: false, error: error.message };
        }
    }

    // 隐藏歌词窗口
    async hideLyricsWindow() {
        try {
            if (this.lyricsWindow && !this.lyricsWindow.isDestroyed()) {
                this.lyricsWindow.hide();
            }
            return { success: true };
        } catch (error) {
            console.error('隐藏歌词窗口失败:', error);
            return { success: false, error: error.message };
        }
    }

    // 设置IPC处理器
    setupIPC() {
        // 工具管理功能
        ipcMain.handle('tools-force-download', async (event, toolName) => {
            try {
                console.log(`强制重新下载工具: ${toolName}`);
                
                // 提供进度回调
                const onProgress = (progress, downloaded, total) => {
                    if (this.mainWindow) {
                        this.mainWindow.webContents.send('tool-download-progress', {
                            tool: toolName,
                            progress,
                            downloaded,
                            total
                        });
                    }
                };
                
                const result = await this.toolsManager.downloadTool(toolName, onProgress);
                console.log(`强制下载 ${toolName} 完成: ${result}`);
                
                return {
                    success: true,
                    path: result,
                    message: `${toolName} 工具下载完成`
                };
                
            } catch (error) {
                console.error(`强制下载 ${toolName} 失败:`, error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        ipcMain.handle('tools-diagnose', async (event, toolName) => {
            try {
                const diagnosis = await this.toolsManager.diagnoseToolStatus(toolName);
                return {
                    success: true,
                    diagnosis
                };
            } catch (error) {
                console.error(`诊断 ${toolName} 失败:`, error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        ipcMain.handle('tools-get-status', async (event) => {
            try {
                const tools = ['yt-dlp', 'ffmpeg'];
                const status = {};
                
                for (const tool of tools) {
                    status[tool] = {
                        available: await this.toolsManager.isToolAvailable(tool),
                        path: await this.toolsManager.getExecutableCommand(tool),
                        systemAvailable: await this.toolsManager.isSystemToolAvailable(tool)
                    };
                }
                
                return {
                    success: true,
                    status
                };
            } catch (error) {
                console.error('获取工具状态失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        ipcMain.handle('tools-validate-binaries', async (event) => {
            try {
                const validation = await this.validateBinaries();
                return {
                    success: true,
                    validation
                };
            } catch (error) {
                console.error('验证二进制文件失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        ipcMain.handle('tools-reset', async (event) => {
            try {
                console.log('重置工具设置...');
                
                // 重新设置工具
                const results = await this.toolsManager.setupTools((tool, progress, downloaded, total) => {
                    if (this.mainWindow) {
                        this.mainWindow.webContents.send('tool-download-progress', {
                            tool,
                            progress,
                            downloaded,
                            total
                        });
                    }
                });
                
                return {
                    success: true,
                    results
                };
                
            } catch (error) {
                console.error('重置工具失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        ipcMain.handle('debug-get-paths', async (event) => {
            try {
                const paths = {
                    appBinDir: this.toolsManager.appBinDir,
                    userBinDir: this.toolsManager.userBinDir,
                    musicDir: this.musicDir,
                    tempDir: this.tempDir,
                    thumbnailsDir: this.thumbnailsDir,
                    lyricsDir: this.lyricsDir,
                    isPackaged: app.isPackaged,
                    resourcesPath: process.resourcesPath
                };
                
                return {
                    success: true,
                    paths
                };
            } catch (error) {
                console.error('获取路径信息失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        // 应用控制
        ipcMain.handle('app-quit', async () => {
            app.quit();
        });

        ipcMain.handle('app-relaunch', async () => {
            app.relaunch();
            app.exit();
        });

        ipcMain.handle('window-open-dev-tools', async () => {
            if (this.mainWindow) {
                this.mainWindow.webContents.openDevTools();
            }
        });
        
        ipcMain.handle('window-show-dev-tools', async () => {
            if (this.mainWindow) {
                this.mainWindow.webContents.openDevTools();
            }
        });

        ipcMain.handle('cleanup-temp-files', async () => {
            try {
                const tempFiles = await fs.readdir(this.tempDir);
                for (const file of tempFiles) {
                    await fs.unlink(path.join(this.tempDir, file));
                }
                return { success: true, count: tempFiles.length };
            } catch (error) {
                console.error('清理临时文件失败:', error);
                return { success: false, error: error.message };
            }
        });

        // 系统信息
        ipcMain.handle('system-info', async () => {
            try {
                const info = {
                    platform: process.platform,
                    arch: process.arch,
                    electronVersion: process.versions.electron,
                    nodeVersion: process.versions.node,
                    chromeVersion: process.versions.chrome,
                    userDataPath: app.getPath('userData'),
                    appPath: app.getAppPath(),
                    isPackaged: app.isPackaged
                };
                
                return {
                    success: true,
                    info
                };
            } catch (error) {
                console.error('获取系统信息失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        // 错误报告
        ipcMain.handle('error-report', async (event, errorInfo) => {
            try {
                console.error('渲染进程错误:', errorInfo);
                
                // 可以在这里添加错误报告逻辑
                // 例如：保存到日志文件、发送到服务器等
                
                return {
                    success: true,
                    message: '错误报告已记录'
                };
            } catch (error) {
                console.error('处理错误报告失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        // 其他功能
        ipcMain.handle('util-clean-filename', async (event, filename) => {
            return this.cleanFileName(filename);
        });

        ipcMain.handle('util-file-exists', async (event, filePath) => {
            return await this.fileExists(filePath);
        });

        ipcMain.handle('util-get-file-size', async (event, filePath) => {
            try {
                const stats = await fs.stat(filePath);
                return {
                    success: true,
                    size: stats.size
                };
            } catch (error) {
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        // 隐私模式（老板键）
        ipcMain.handle('privacy-toggle', async () => {
            // 标题栏按钮 / 应用内快捷键：使用可配置的默认动作
            this.triggerPrivacy(this.privacySettings.toolbarAction || 'overlay');
            return { success: true, active: this.privacyActive };
        });

        ipcMain.handle('privacy-get-settings', async () => {
            return { success: true, settings: JSON.parse(JSON.stringify(this.privacySettings)) };
        });

        // 录制键位期间临时注销全局快捷键
        // （否则按下已注册的老板键会在系统层被拦截直接触发遮罩，录制事件根本到不了渲染进程）
        ipcMain.handle('privacy-suspend-shortcuts', async () => {
            try {
                globalShortcut.unregisterAll();
                this._shortcutsSuspended = true;
                return { success: true };
            } catch (error) {
                return { success: false, error: error.message };
            }
        });

        ipcMain.handle('privacy-resume-shortcuts', async () => {
            try {
                this._shortcutsSuspended = false;
                this.applyPrivacyShortcuts();
                return { success: true };
            } catch (error) {
                return { success: false, error: error.message };
            }
        });

        ipcMain.handle('privacy-set-settings', async (event, settings) => {
            try {
                const normalized = this.normalizePrivacySettings(settings);
                if (!normalized) {
                    return { success: false, error: '无效的设置' };
                }

                this.privacySettings = normalized;
                await this.database.setSetting('privacy_settings', normalized);

                // 重新注册快捷键
                this.applyPrivacyShortcuts();

                return { success: true, settings: JSON.parse(JSON.stringify(normalized)) };
            } catch (error) {
                console.error('保存隐私设置失败:', error);
                return { success: false, error: error.message };
            }
        });

        // 主题设置
        ipcMain.handle('theme-set', async (event, theme) => {
            try {
                await this.database.setSetting('theme', theme);
                return {
                    success: true,
                    theme
                };
            } catch (error) {
                console.error('设置主题失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        ipcMain.handle('theme-get', async () => {
            try {
                const theme = await this.database.getSetting('theme', 'dark');
                return {
                    success: true,
                    theme
                };
            } catch (error) {
                console.error('获取主题失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        // 应用信息
        ipcMain.handle('app-get-version', async () => {
            try {
                const packageInfo = require('./package.json');
                return {
                    success: true,
                    version: packageInfo.version,
                    name: packageInfo.name,
                    description: packageInfo.description,
                    author: packageInfo.author
                };
            } catch (error) {
                console.error('获取应用信息失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        // ==================== 存储位置（自定义音乐目录 + 迁移） ====================

        // 存储信息：当前音乐目录、文件数、占用
        ipcMain.handle('storage-get-info', async () => {
            try {
                let fileCount = 0;
                let totalSize = 0;
                try {
                    const files = await fs.readdir(this.musicDir);
                    for (const file of files) {
                        const stats = await fs.stat(path.join(this.musicDir, file));
                        if (stats.isFile()) {
                            fileCount++;
                            totalSize += stats.size;
                        }
                    }
                } catch (e) { /* 目录为空或不存在 */ }

                return {
                    success: true,
                    musicDir: this.musicDir,
                    defaultDir: path.join(app.getPath('userData'), 'music'),
                    isDefault: this.musicDir === path.join(app.getPath('userData'), 'music'),
                    fileCount,
                    totalSize
                };
            } catch (error) {
                return { success: false, error: error.message };
            }
        });

        // 选择新存储目录
        ipcMain.handle('storage-choose-dir', async () => {
            const result = await dialog.showOpenDialog(this.mainWindow, {
                title: '选择音乐存储位置',
                properties: ['openDirectory', 'createDirectory']
            });
            if (!result.canceled && result.filePaths.length > 0) {
                return result.filePaths[0];
            }
            return null;
        });

        // 迁移音乐文件到新目录（复制 → 更新数据库路径 → 删除旧文件）
        ipcMain.handle('storage-migrate', async (event, newDir) => {
            try {
                if (!newDir || typeof newDir !== 'string' || !newDir.trim()) {
                    return { success: false, error: '无效的目录' };
                }
                newDir = newDir.trim();
                if (path.resolve(newDir) === path.resolve(this.musicDir)) {
                    return { success: false, error: '新旧目录相同' };
                }

                const sendProgress = (text) => {
                    if (this.mainWindow) {
                        this.mainWindow.webContents.send('storage-migrate-progress', { text });
                    }
                };

                await fs.mkdir(newDir, { recursive: true });

                // 1. 复制文件
                sendProgress('正在复制文件...');
                let copied = 0, skipped = 0;
                const oldDir = this.musicDir;
                let files = [];
                try {
                    files = await fs.readdir(oldDir);
                } catch (e) { /* 旧目录为空 */ }

                for (const file of files) {
                    const srcFile = path.join(oldDir, file);
                    const stats = await fs.stat(srcFile).catch(() => null);
                    if (!stats || !stats.isFile()) continue;
                    await fs.copyFile(srcFile, path.join(newDir, file));
                    copied++;
                    sendProgress(`正在复制文件... ${copied}`);
                }

                // 2. 更新数据库路径
                sendProgress('正在更新数据库记录...');
                const updatedRecords = await this.database.migrateSongsPath(oldDir, newDir);

                // 3. 删除旧目录中的文件（已复制过去）
                sendProgress('正在清理旧目录...');
                for (const file of files) {
                    await fs.unlink(path.join(oldDir, file)).catch(() => {});
                }

                // 4. 保存设置并切换
                this.musicDir = newDir;
                await this.database.setSetting('music_dir', newDir);

                console.log(`存储迁移完成：${copied} 个文件，${updatedRecords} 条记录`);
                return { success: true, copied, updatedRecords, musicDir: newDir };
            } catch (error) {
                console.error('存储迁移失败:', error);
                return { success: false, error: error.message };
            }
        });

        // ==================== 工具更新（yt-dlp） ====================

        // 检查 yt-dlp 版本更新（本地 vs GitHub latest）
        ipcMain.handle('tools-check-update', async () => {
            try {
                const localPath = await this.toolsManager.getExecutableCommand('yt-dlp');
                if (!localPath) {
                    return { success: false, error: 'yt-dlp 工具不可用' };
                }

                // 本地版本
                const localVersion = await new Promise((resolve) => {
                    const child = spawn(localPath, ['--version'], { windowsHide: true });
                    let out = '';
                    child.stdout.on('data', (d) => { out += d.toString(); });
                    child.on('close', () => resolve(out.trim()));
                    child.on('error', () => resolve(''));
                });

                // GitHub 最新版本号
                const https = require('https');
                const remote = await new Promise((resolve, reject) => {
                    const req = https.get('https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest', {
                        headers: { 'User-Agent': 'SakuraEcho-Updater', 'Accept': 'application/vnd.github+json' },
                        timeout: 10000
                    }, (res) => {
                        if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode)); return; }
                        let body = '';
                        res.on('data', (c) => { body += c; });
                        res.on('end', () => {
                            try { resolve(String(JSON.parse(body).tag_name || '')); } catch (e) { reject(e); }
                        });
                    });
                    req.on('timeout', () => req.destroy(new Error('网络超时')));
                    req.on('error', reject);
                });

                if (!localVersion || !remote) {
                    return { success: false, error: '获取版本信息失败' };
                }

                return {
                    success: true,
                    local: localVersion,
                    remote,
                    hasUpdate: localVersion !== remote
                };
            } catch (error) {
                return { success: false, error: error.message };
            }
        });

        // 更新 yt-dlp（下载最新版到用户目录，用户目录优先级高于内置版本）
        ipcMain.handle('tools-update-ytdlp', async () => {
            try {
                await this.toolsManager.downloadTool('yt-dlp', (progress, downloaded, total) => {
                    if (this.mainWindow) {
                        this.mainWindow.webContents.send('tool-download-progress', {
                            tool: 'yt-dlp', progress, downloaded, total
                        });
                    }
                });
                const newPath = await this.toolsManager.getExecutableCommand('yt-dlp');
                return { success: true, path: newPath };
            } catch (error) {
                return { success: false, error: error.message };
            }
        });

    
        // 检查更新（GitHub Releases；网络不通时静默失败）
        ipcMain.handle('app-check-update', async () => {
            return await this.checkForUpdates();
        });

        // 帮助和关于
        ipcMain.handle('help-get-shortcuts', async () => {
            try {
                const shortcuts = [
                    { key: 'Space', description: '播放/暂停' },
                    { key: 'Ctrl+O', description: '打开文件' },
                    { key: 'Ctrl+L', description: '显示歌词' },
                    { key: 'Ctrl+F', description: '搜索' },
                    { key: 'Ctrl+P', description: '播放列表' },
                    { key: 'Ctrl+S', description: '设置' },
                    { key: 'Ctrl+Q', description: '退出' },
                    { key: 'Ctrl+R', description: '刷新' },
                    { key: 'F11', description: '全屏' },
                    { key: 'F12', description: '开发者工具' }
                ];
                
                return {
                    success: true,
                    shortcuts
                };
            } catch (error) {
                console.error('获取快捷键帮助失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        ipcMain.handle('help-get-about', async () => {
            try {
                const packageInfo = require('./package.json');
                const about = {
                    name: packageInfo.name,
                    version: packageInfo.version,
                    description: packageInfo.description,
                    author: packageInfo.author,
                    license: packageInfo.license,
                    electronVersion: process.versions.electron,
                    nodeVersion: process.versions.node,
                    chromeVersion: process.versions.chrome,
                    platform: process.platform,
                    arch: process.arch
                };
                
                return {
                    success: true,
                    about
                };
            } catch (error) {
                console.error('获取关于信息失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        // 文件操作
        ipcMain.handle('file-select-music', async () => {
            const result = await dialog.showOpenDialog(this.mainWindow, {
                title: '选择音乐文件',
                properties: ['openFile', 'multiSelections'],
                filters: [
                    { name: '音频文件', extensions: ['mp3', 'm4a', 'wav', 'flac', 'aac'] },
                    { name: '所有文件', extensions: ['*'] }
                ]
            });

            if (!result.canceled && result.filePaths.length > 0) {
                const songs = [];
                for (const filePath of result.filePaths) {
                    try {
                        const songData = await this.extractAudioMetadata(filePath);
                        const songId = await this.database.addSong(songData);
                        songs.push({ ...songData, id: songId });

                        // 自动分析音量（后台进行，不阻塞）
                        const targetLufs = await this.database.getSetting('volume_target_lufs', -16);
                        this.analyzeSongVolume(songId, targetLufs).catch(error => {
                            console.log('音量分析失败（不影响导入）:', error.message);
                        });
                    } catch (error) {
                        console.error('处理音乐文件失败:', filePath, error);
                    }
                }
                return songs;
            }
            return [];
        });

        ipcMain.handle('file-show-in-explorer', async (event, filePath) => {
            shell.showItemInFolder(filePath);
        });

        // 选择 cookies.txt 文件（YouTube 下载用）
        ipcMain.handle('file-select-cookies', async () => {
            const result = await dialog.showOpenDialog(this.mainWindow, {
                title: '选择 cookies.txt 文件',
                properties: ['openFile'],
                filters: [
                    { name: 'Cookies 文件', extensions: ['txt'] },
                    { name: '所有文件', extensions: ['*'] }
                ]
            });

            if (!result.canceled && result.filePaths.length > 0) {
                return result.filePaths[0];
            }
            return null;
        });

        ipcMain.handle('file-open-external', async (event, url) => {
            shell.openExternal(url);
        });

        // 下载功能
        ipcMain.handle('download-bilibili-video', async (event, url, options = {}) => {
            return await this.downloadBilibiliVideo(url, options);
        });

        // 通用音源下载（B站 / YouTube，同一管线）
        ipcMain.handle('download-media', async (event, url, options = {}) => {
            return await this.downloadBilibiliVideo(url, options);
        });

        ipcMain.handle('download-get-video-info', async (event, url) => {
            return await this.getVideoInfo(url);
        });

        // ==================== 语音识别（音频转歌词） ====================

        // whisper 状态（工具 + 模型列表 + 当前选择）
        ipcMain.handle('whisper-get-status', async () => {
            try {
                return {
                    success: true,
                    toolAvailable: !!(await this.toolsManager.getExecutableCommand('whisper')),
                    models: await this.toolsManager.listWhisperModels(),
                    currentModel: await this.database.getSetting('whisper_model', 'small')
                };
            } catch (error) {
                return { success: false, error: error.message };
            }
        });

        // 下载模型（用户选择规格后才下载，带进度事件）
        ipcMain.handle('whisper-download-model', async (event, modelKey) => {
            try {
                await this.toolsManager.downloadWhisperModel(modelKey, (progress, downloaded, total) => {
                    if (this.mainWindow) {
                        this.mainWindow.webContents.send('whisper-model-progress', {
                            modelKey, progress, downloaded, total
                        });
                    }
                });
                return { success: true };
            } catch (error) {
                console.error(`模型 ${modelKey} 下载失败:`, error);
                return { success: false, error: error.message };
            }
        });

        // 设置当前使用的模型
        ipcMain.handle('whisper-set-model', async (event, modelKey) => {
            if (!this.toolsManager.whisperModels[modelKey]) {
                return { success: false, error: '未知的模型规格' };
            }
            await this.database.setSetting('whisper_model', modelKey);
            return { success: true };
        });

        // 删除模型（释放磁盘空间）
        ipcMain.handle('whisper-delete-model', async (event, modelKey) => {
            return { success: await this.toolsManager.deleteWhisperModel(modelKey) };
        });

        // 查询没有歌词的内容（批量 AI 转写用）
        ipcMain.handle('lyrics-get-missing', async () => {
            try {
                const songs = await this.database.getAllSongs();
                const stems = await this.lyricsManager.listLyricsStems();
                const missing = songs
                    .filter(s => !stems.has(this.lyricsManager.cleanFileName(s.title)))
                    .map(s => ({ id: s.id, title: s.title }));
                return { success: true, songs: missing };
            } catch (error) {
                console.error('查询缺歌词内容失败:', error);
                return { success: false, error: error.message };
            }
        });

        // 已有歌词的标题主干集合（列表标记用，避免重复识别）
        ipcMain.handle('lyrics-get-existing', async () => {
            try {
                const stems = await this.lyricsManager.listLyricsStems();
                return { success: true, stems: Array.from(stems) };
            } catch (error) {
                return { success: false, error: error.message };
            }
        });

        // 音频转歌词（whisper 多语言自动检测 → LRC）
        ipcMain.handle('transcribe-song', async (event, songId) => {
            try {
                return await this.transcribeSong(songId);
            } catch (error) {
                if (this.downloadCancelRequested) {
                    return { success: false, cancelled: true };
                }
                console.error('音频转写失败:', error);
                return { success: false, error: error.message };
            }
        });

        // 在线歌词匹配（LRCLIB 免费开源歌词库：标题清洗 → 精确 get → 模糊 search + 时长门禁/纯文本兜底）
        ipcMain.handle('lyrics-match-online', async (event, songId) => {
            try {
                const song = await this.database.getSongById(songId);
                if (!song) return { success: false, error: '内容不存在' };
                if (this.mainWindow) {
                    this.mainWindow.webContents.send('transcribe-status', '正在匹配在线歌词库（LRCLIB）...');
                }
                const m = await this.lyricsManager.matchOnlineLyrics(song.title, song.artist, song.duration);
                if (!m) {
                    return { success: false, error: '在线歌词库没有可用歌词' };
                }
                if (m.syncedLyrics) {
                    await this.lyricsManager.saveLyrics(song.title, m.syncedLyrics, 'lrclib');
                } else if (m.plainLyrics) {
                    // 纯文本歌词（无时间轴）：显示不逐句滚动，但内容可用
                    await this.lyricsManager.saveLyrics(song.title, m.plainLyrics, 'lrclib');
                } else {
                    return { success: false, error: '在线歌词库没有可用歌词' };
                }
                return {
                    success: true,
                    matchedTrack: m.matchedTrack,
                    matchedArtist: m.matchedArtist,
                    exact: !!m.exact,
                    noTimeline: !!m.noTimeline,
                    durationDelta: m.durationDelta || 0
                };
            } catch (error) {
                console.error('在线歌词匹配失败:', error);
                return { success: false, error: error.message };
            }
        });

        // 歌词偏移微调（差量，毫秒；写进 LRC 文件头的 [offset:] 标签）
        ipcMain.handle('lyrics-adjust-offset', async (event, songTitle, deltaMs) => {
            try {
                const result = await this.lyricsManager.getLyrics(songTitle);
                if (!result.success) return { success: false, error: '歌词文件不存在' };
                const current = this.lyricsManager.readOffsetMs(result.lyrics);
                const next = await this.lyricsManager.writeOffsetMs(songTitle, current + Math.round(deltaMs));
                return { success: true, offsetMs: next };
            } catch (error) {
                return { success: false, error: error.message };
            }
        });

        // 智能对齐：本地快转写前 45s → 与在线歌词句对模糊匹配 → 偏移中位数写 [offset:]
        ipcMain.handle('lyrics-align', async (event, songId) => {
            return await this.alignLyrics(songId);
        });

        // 取消下载：终止所有下载相关子进程并清理临时文件
        ipcMain.handle('download-cancel', async () => {            try {
                this.downloadCancelRequested = true;

                for (const child of this.downloadProcesses) {
                    try { child.kill(); } catch (e) { /* 进程可能已退出 */ }
                }
                this.downloadProcesses.clear();

                // 清理临时文件（仅清理带 _temp 标记的下载残留）
                try {
                    const files = await fs.readdir(this.tempDir);
                    for (const file of files) {
                        if (file.includes('_temp')) {
                            await fs.unlink(path.join(this.tempDir, file)).catch(() => {});
                        }
                    }
                } catch (e) { /* 目录不存在等情况忽略 */ }

                console.log('下载已取消');
                return { success: true };
            } catch (error) {
                console.error('取消下载失败:', error);
                return { success: false, error: error.message };
            }
        });

        // 歌词功能
        ipcMain.handle('lyrics-download', async (event, url, title) => {
            return await this.lyricsManager.downloadLyrics(url, title, (progress) => {
                event.sender.send('lyrics-download-progress', progress);
            });
        });
        // 注：曾有 lyrics-search 处理器调用不存在的 searchLyrics 方法（一旦
        // 触发必抛 TypeError），preload/渲染端均无引用，已删除

        ipcMain.handle('lyrics-get', async (event, title) => {
            const result = await this.lyricsManager.getLyrics(title);
            // 渲染进程需要的是 [{time, text}] 数组，这里解析 LRC 原文；
            // offsetMs / source 一并返回（面板显示偏移与来源徽章）
            if (result.success && result.lyrics) {
                result.offsetMs = this.lyricsManager.readOffsetMs(result.lyrics);
                result.source = this.lyricsManager.readSource(result.lyrics);
                result.lyrics = this.lyricsManager.parseLrcContent(result.lyrics) || [];
            }
            return result;
        });

        ipcMain.handle('lyrics-delete', async (event, title) => {
            return await this.lyricsManager.deleteLyrics(title);
        });

        ipcMain.handle('lyrics-show-window', async (event, lyrics) => {
            return await this.showLyricsWindow(lyrics);
        });

        ipcMain.handle('lyrics-hide-window', async () => {
            return await this.hideLyricsWindow();
        });

        // 数据库操作
        ipcMain.handle('database-get-songs', async () => {
            return await this.database.getAllSongs();
        });
        
        ipcMain.handle('database-get-all-songs', async () => {
            return await this.database.getAllSongs();
        });

        ipcMain.handle('database-add-song', async (event, songData) => {
            return await this.database.addSong(songData);
        });

        ipcMain.handle('database-update-song', async (event, songId, songData) => {
            return await this.database.updateSong(songId, songData);
        });

        ipcMain.handle('database-delete-song', async (event, songId) => {
            // 完整删除：音频文件 + 缩略图 + 歌词文件 + 数据库记录
            // 播放停止由渲染进程在调用前自行处理（音频元素在渲染进程）
            return await this.deleteSongWithFile(songId);
        });

        ipcMain.handle('database-remove-song', async (event, songId) => {
            return await this.deleteSongWithFile(songId);
        });

        // 播放列表功能
        ipcMain.handle('database-create-playlist', async (event, name, description) => {
            // 兼容旧接口（只有name参数）
            if (typeof description === 'undefined') {
                description = '';
            }
            return await this.database.createPlaylist(name, description);
        });

        ipcMain.handle('database-get-all-playlists', async () => {
            return await this.database.getAllPlaylists();
        });

        ipcMain.handle('database-get-playlist', async (event, playlistId) => {
            return await this.database.getPlaylist(playlistId);
        });

        ipcMain.handle('database-update-playlist', async (event, playlistId, name, description) => {
            return await this.database.updatePlaylist(playlistId, name, description);
        });

        ipcMain.handle('database-remove-playlist', async (event, playlistId) => {
            return await this.database.removePlaylist(playlistId);
        });

        ipcMain.handle('database-delete-playlist', async (event, playlistId) => {
            return await this.database.removePlaylist(playlistId);
        });

        ipcMain.handle('database-get-playlist-songs', async (event, playlistId) => {
            return await this.database.getPlaylistSongs(playlistId);
        });

        ipcMain.handle('database-add-to-playlist', async (event, playlistId, songId) => {
            return await this.database.addToPlaylist(playlistId, songId);
        });
        
        ipcMain.handle('database-add-song-to-playlist', async (event, playlistId, songId) => {
            return await this.database.addToPlaylist(playlistId, songId);
        });

        ipcMain.handle('database-remove-from-playlist', async (event, playlistId, songId) => {
            return await this.database.removeFromPlaylist(playlistId, songId);
        });
        
        ipcMain.handle('database-remove-song-from-playlist', async (event, playlistId, songId) => {
            return await this.database.removeFromPlaylist(playlistId, songId);
        });

        // 收藏功能
        ipcMain.handle('database-toggle-favorite', async (event, songId) => {
            return await this.database.toggleFavorite(songId);
        });

        ipcMain.handle('database-get-favorites', async () => {
            return await this.database.getFavorites();
        });

        // 搜索功能
        ipcMain.handle('database-search-songs', async (event, query) => {
            return await this.database.searchSongs(query);
        });

        ipcMain.handle('database-get-songs-by-artist', async (event, artist) => {
            return await this.database.getSongsByArtist(artist);
        });

        ipcMain.handle('database-get-songs-by-album', async (event, album) => {
            return await this.database.getSongsByAlbum(album);
        });

        // 统计功能
        ipcMain.handle('database-get-stats', async () => {
            return await this.database.getStats();
        });

        // 新增歌单功能
        ipcMain.handle('database-is-song-in-playlist', async (event, playlistId, songId) => {
            return await this.database.isSongInPlaylist(playlistId, songId);
        });

        ipcMain.handle('database-get-song-playlists', async (event, songId) => {
            return await this.database.getSongPlaylists(songId);
        });

        ipcMain.handle('database-add-songs-to-playlist', async (event, playlistId, songIds) => {
            return await this.database.addSongsToPlaylist(playlistId, songIds);
        });

        // 播放历史功能
        ipcMain.handle('database-add-play-history', async (event, songId) => {
            return await this.database.addPlayHistory(songId);
        });

        ipcMain.handle('database-get-play-history', async (event, limit = 100) => {
            return await this.database.getPlayHistory(limit);
        });

        ipcMain.handle('database-get-recently-played', async (event, limit = 50) => {
            return await this.database.getRecentlyPlayed(limit);
        });

        ipcMain.handle('database-cleanup-play-history', async (event, keepCount = 1000) => {
            return await this.database.cleanupPlayHistory(keepCount);
        });

        // 设置管理功能
        ipcMain.handle('database-set-setting', async (event, key, value) => {
            return await this.database.setSetting(key, value);
        });

        ipcMain.handle('database-get-setting', async (event, key, defaultValue = null) => {
            return await this.database.getSetting(key, defaultValue);
        });

        ipcMain.handle('database-get-all-settings', async () => {
            return await this.database.getAllSettings();
        });

        ipcMain.handle('database-delete-setting', async (event, key) => {
            return await this.database.deleteSetting(key);
        });

        // 音量分析功能
        ipcMain.handle('volume-analyze-song', async (event, songId, targetLufs = -16) => {
            return await this.analyzeSongVolume(songId, targetLufs);
        });

        ipcMain.handle('volume-get-unanalyzed-songs', async () => {
            return await this.database.getUnanalyzedSongs();
        });

        ipcMain.handle('volume-get-stats', async () => {
            const total = await this.database.getTotalSongsCount();
            const analyzed = await this.database.getAnalyzedSongsCount();
            return {
                total: total,
                analyzed: analyzed,
                unanalyzed: total - analyzed
            };
        });

        // 批量更新所有已分析歌曲的音量增益（当目标响度改变时调用）
        ipcMain.handle('volume-batch-update-gains', async (event, newTargetLufs) => {
            return await this.database.batchUpdateVolumeGains(newTargetLufs);
        });

        // 文件状态检查
        ipcMain.handle('file-check-songs-status', async () => {
            try {
                const result = await this.checkSongsFileStatus();
                return result;
            } catch (error) {
                console.error('检查歌曲文件状态失败:', error);
                return { success: false, error: error.message };
            }
        });
        
        ipcMain.handle('check-songs-file-status', async () => {
            try {
                const result = await this.checkSongsFileStatus();
                return { success: true, result };
                    } catch (error) {
                console.error('检查歌曲文件状态失败:', error);
                return { success: false, error: error.message };
            }
        });

        // 音频元数据提取
        ipcMain.handle('extract-audio-metadata', async (event, filePath) => {
            try {
                const metadata = await this.extractAudioMetadata(filePath);
                return { success: true, metadata };
            } catch (error) {
                console.error('提取音频元数据失败:', error);
                return { success: false, error: error.message };
            }
        });

        // 音频转换
        ipcMain.handle('convert-to-mp3', async (event, inputPath, outputName) => {
            try {
                const outputPath = await this.convertToMP3(inputPath, outputName);
                return { success: true, outputPath };
            } catch (error) {
                console.error('转换音频失败:', error);
                return { success: false, error: error.message };
            }
        });

        // 缩略图处理
        ipcMain.handle('download-thumbnail', async (event, url, title) => {
            try {
                const thumbnailPath = await this.downloadThumbnail(url, title);
                return { success: true, thumbnailPath };
            } catch (error) {
                console.error('下载缩略图失败:', error);
                return { success: false, error: error.message };
            }
        });

        // 获取视频信息
        ipcMain.handle('get-video-info', async (event, url) => {
            try {
                const videoInfo = await this.getVideoInfo(url);
                return { success: true, videoInfo };
            } catch (error) {
                console.error('获取视频信息失败:', error);
                return { success: false, error: error.message };
            }
        });

        // 歌词窗口管理
        ipcMain.handle('show-lyrics-window', async (event, lyrics) => {
            try {
                await this.showLyricsWindow(lyrics);
                return { success: true };
            } catch (error) {
                console.error('显示歌词窗口失败:', error);
                return { success: false, error: error.message };
            }
        });

        ipcMain.handle('hide-lyrics-window', async () => {
            try {
                await this.hideLyricsWindow();
                return { success: true };
            } catch (error) {
                console.error('隐藏歌词窗口失败:', error);
                return { success: false, error: error.message };
            }
        });

        // 清理方法
        ipcMain.handle('cleanup', async () => {
            try {
                await this.cleanup();
                return { success: true };
            } catch (error) {
                console.error('清理失败:', error);
                return { success: false, error: error.message };
            }
        });

        // 全屏功能
        ipcMain.handle('window-toggle-fullscreen', async () => {
            try {
                if (this.mainWindow) {
                    const isFullscreen = this.mainWindow.isFullScreen();
                    this.mainWindow.setFullScreen(!isFullscreen);
                    return { success: true, isFullscreen: !isFullscreen };
                }
                return { success: false, error: '主窗口未找到' };
            } catch (error) {
                console.error('切换全屏失败:', error);
                return { success: false, error: error.message };
            }
        });

        // 窗口控制
        ipcMain.handle('window-minimize', async () => {
            try {
                if (this.mainWindow) {
                    this.mainWindow.minimize();
                    return { success: true };
                }
                return { success: false, error: '主窗口未找到' };
            } catch (error) {
                console.error('最小化窗口失败:', error);
                return { success: false, error: error.message };
            }
        });

        ipcMain.handle('window-maximize', async () => {
            try {
                if (this.mainWindow) {
                    if (this.mainWindow.isMaximized()) {
                        this.mainWindow.unmaximize();
                    } else {
                        this.mainWindow.maximize();
                    }
                    return { success: true, isMaximized: this.mainWindow.isMaximized() };
                }
                return { success: false, error: '主窗口未找到' };
            } catch (error) {
                console.error('最大化窗口失败:', error);
                return { success: false, error: error.message };
            }
        });

        ipcMain.handle('window-close', async () => {
            try {
                if (this.mainWindow) {
                    this.mainWindow.close();
                    return { success: true };
                }
                return { success: false, error: '主窗口未找到' };
            } catch (error) {
                console.error('关闭窗口失败:', error);
                return { success: false, error: error.message };
            }
        });

        // 开发者工具
        ipcMain.handle('dev-clear-cache', async () => {
            try {
                if (this.mainWindow) {
                    await this.mainWindow.webContents.session.clearCache();
                    return { success: true };
                }
                return { success: false, error: '主窗口未找到' };
            } catch (error) {
                console.error('清理缓存失败:', error);
                return { success: false, error: error.message };
            }
        });

        ipcMain.handle('dev-clear-storage', async () => {
            try {
                if (this.mainWindow) {
                    await this.mainWindow.webContents.session.clearStorageData();
                    return { success: true };
                }
                return { success: false, error: '主窗口未找到' };
            } catch (error) {
                console.error('清理存储失败:', error);
                return { success: false, error: error.message };
            }
        });

        // 性能监控
        ipcMain.handle('performance-get-memory', async () => {
            try {
                const memoryUsage = process.memoryUsage();
                return {
                    success: true,
                    memory: {
                        rss: memoryUsage.rss,
                        heapTotal: memoryUsage.heapTotal,
                        heapUsed: memoryUsage.heapUsed,
                        external: memoryUsage.external
                    }
                };
            } catch (error) {
                console.error('获取内存使用失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        ipcMain.handle('performance-get-cpu', async () => {
            try {
                const cpuUsage = process.cpuUsage();
                return {
                    success: true,
                    cpu: {
                        user: cpuUsage.user,
                        system: cpuUsage.system
                    }
                };
            } catch (error) {
                console.error('获取CPU使用失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        // 资源管理
        ipcMain.handle('resource-get-disk-usage', async () => {
            try {
                const dirs = [this.musicDir, this.tempDir, this.thumbnailsDir, this.lyricsDir];
                const usage = {};
                
                for (const dir of dirs) {
                    let totalSize = 0;
                    let fileCount = 0;
                    
                    try {
                        const files = await fs.readdir(dir);
                        for (const file of files) {
                            const filePath = path.join(dir, file);
                            const stats = await fs.stat(filePath);
                            if (stats.isFile()) {
                                totalSize += stats.size;
                                fileCount++;
                            }
                        }
                    } catch (error) {
                        console.warn(`无法读取目录 ${dir}:`, error);
                    }
                    
                    usage[path.basename(dir)] = {
                        totalSize,
                        fileCount,
                        path: dir
                    };
                }
                
                return {
                    success: true,
                    usage
                };
            } catch (error) {
                console.error('获取磁盘使用失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        // 统计信息
        ipcMain.handle('stats-get-usage', async () => {
            try {
                const stats = await this.database.getStats();
                return {
                    success: true,
                    stats
                };
            } catch (error) {
                console.error('获取使用统计失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        // 备份和恢复
        ipcMain.handle('backup-database', async () => {
            try {
                const backupPath = path.join(app.getPath('userData'), 'backups');
                await fs.mkdir(backupPath, { recursive: true });
                
                const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
                const backupFile = path.join(backupPath, `music_backup_${timestamp}.db`);
                
                await fs.copyFile(path.join(app.getPath('userData'), 'music.db'), backupFile);
                
                return {
                    success: true,
                    backupPath: backupFile
                };
            } catch (error) {
                console.error('备份数据库失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        ipcMain.handle('restore-database', async (event, backupPath) => {
            try {
                const dbPath = path.join(app.getPath('userData'), 'music.db');
                
                // 关闭当前数据库连接
                await this.database.close();
                
                // 恢复数据库文件
                await fs.copyFile(backupPath, dbPath);
                
                // 重新初始化数据库
                await this.database.initialize();
                
                return {
                    success: true,
                    message: '数据库恢复成功'
                };
            } catch (error) {
                console.error('恢复数据库失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        // 实验性功能
        ipcMain.handle('experimental-feature-toggle', async (event, featureName, enabled) => {
            try {
                const configStr = await this.database.getSetting('experimental_features', '{}');
                const config = JSON.parse(configStr);
                config[featureName] = enabled;
                
                await this.database.setSetting('experimental_features', JSON.stringify(config));
                
                return {
                    success: true,
                    feature: featureName,
                    enabled
                };
            } catch (error) {
                console.error('切换实验性功能失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        ipcMain.handle('experimental-get-features', async () => {
            try {
                const configStr = await this.database.getSetting('experimental_features', '{}');
                const features = JSON.parse(configStr);
                
                return {
                    success: true,
                    features
                };
            } catch (error) {
                console.error('获取实验性功能失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        // 语言设置
        ipcMain.handle('i18n-set-language', async (event, language) => {
            try {
                await this.database.setSetting('language', language);
                return {
                    success: true,
                    language
                };
            } catch (error) {
                console.error('设置语言失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        ipcMain.handle('i18n-get-language', async () => {
            try {
                const language = await this.database.getSetting('language', 'zh-CN');
                return {
                    success: true,
                    language
                };
            } catch (error) {
                console.error('获取语言失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        // 兼容性处理器 - 清理缺失的歌曲
        ipcMain.handle('file-clean-missing-songs', async () => {
            try {
                const missingFiles = await this.checkSongsFileStatus();
                let cleaned = 0;
                
                for (const missing of missingFiles) {
                    await this.database.removeSong(missing.id);
                    cleaned++;
                }
                
                return {
                    success: true,
                    cleaned,
                    message: `已清理 ${cleaned} 个缺失的歌曲记录`
                };
            } catch (error) {
                console.error('清理缺失歌曲失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        // 兼容性处理器 - 检查文件状态
        ipcMain.handle('file-check-status', async (event, filePath) => {
            try {
                const exists = await this.fileExists(filePath);
                return {
                    success: true,
                    exists,
                    path: filePath
                };
            } catch (error) {
                console.error('检查文件状态失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        // 兼容性处理器 - 歌词保存
        ipcMain.handle('lyrics-save', async (event, songTitle, lrcContent, source) => {
            try {
                const result = await this.lyricsManager.saveLyrics(songTitle, lrcContent, source || null);
                return {
                    success: true,
                    result
                };
            } catch (error) {
                console.error('保存歌词失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        // 兼容性处理器 - 歌词窗口切换
        ipcMain.handle('lyrics-window-toggle', async () => {
            try {
                if (this.lyricsWindow && !this.lyricsWindow.isDestroyed()) {
                    this.lyricsWindow.close();
                    this.lyricsWindow = null;
                    return { success: true, visible: false };
                } else {
                    await this.showLyricsWindow();
                    return { success: true, visible: true };
                }
            } catch (error) {
                console.error('切换歌词窗口失败:', error);
                return {
                    success: false,
                    error: error.message
                };
            }
        });

        // 兼容性处理器 - 歌词窗口更新
        ipcMain.handle('lyrics-window-update', async (event, text) => {
            return await this.updateLyricsWindowText(text);
        });

        // 桌面歌词窗口事件处理
        let dragData = null;
        
        // 歌词窗口关闭
        ipcMain.on('lyrics-window-close', () => {
            if (this.lyricsWindow && !this.lyricsWindow.isDestroyed()) {
                this.lyricsWindow.close();
                this.lyricsWindow = null;
            }
        });

        // 穿透锁定切换：锁定 = 歌词窗口鼠标穿透（点击/悬停直接落到底层应用，
        // 防止工作时误触歌词），解锁 = 恢复可拖动定位。置顶不再参与锁定语义
        ipcMain.on('lyrics-window-lock-toggle', () => {
            if (!this.lyricsWindow || this.lyricsWindow.isDestroyed()) return;
            this.lyricsLocked = !this.lyricsLocked;
            this.applyLyricsMousePass();
            this.lyricsWindow.webContents.send('lyrics-lock-changed', this.lyricsLocked);
        });

        // 指针进入/离开控制条：穿透态下只有按钮条区域临时恢复交互
        ipcMain.on('lyrics-window-hover', (event, onStrip) => {
            this.lyricsPointerOnStrip = !!onStrip;
            this.applyLyricsMousePass();
        });
        
        // 歌词窗口拖动开始
        ipcMain.on('lyrics-window-drag-start', (event, data) => {
            if (this.lyricsWindow && !this.lyricsWindow.isDestroyed()) {
                const [windowX, windowY] = this.lyricsWindow.getPosition();
                dragData = {
                    startX: data.startX,
                    startY: data.startY,
                    startWindowX: windowX,
                    startWindowY: windowY
                };
            }
        });
        
        // 歌词窗口拖动移动
        ipcMain.on('lyrics-window-drag-move', (event, data) => {
            if (this.lyricsWindow && !this.lyricsWindow.isDestroyed() && dragData) {
                const newX = dragData.startWindowX + data.screenX - dragData.startX;
                const newY = dragData.startWindowY + data.screenY - dragData.startY;
                this.lyricsWindow.setPosition(newX, newY);
            }
        });
        
        // 歌词窗口拖动结束
        ipcMain.on('lyrics-window-drag-end', () => {
            dragData = null;
        });

    }

    // 获取网络参数（UA / Referer / 代理 / cookies）
    // B站对无 cookie 的 API 请求会返回 412（2024 年起逐步收紧的风控，与 IP/时段相关，
    // 这就是"以前能下现在不行"的原因）。解法：先调 B站公开的 finger/spi 接口领一组
    // 匿名 buvid3/buvid4 cookie（社区验证的方案），随请求一起发送
    async getNetworkArgs(url = '') {
        const args = [
            '--user-agent',
            BROWSER_UA
        ];

        if (/bilibili\.com|b23\.tv/i.test(url)) {
            args.push('--add-headers', 'Referer:https://www.bilibili.com/');
        } else if (/youtube\.com|youtu\.be/i.test(url)) {
            args.push('--add-headers', 'Referer:https://www.youtube.com/');
        }

        try {
            const proxy = await this.database.getSetting('download_proxy', '');
            if (proxy && typeof proxy === 'string' && proxy.trim()) {
                args.push('--proxy', proxy.trim());
            }
            const cookiesPath = await this.database.getSetting('cookies_path', '');
            if (cookiesPath && typeof cookiesPath === 'string' && cookiesPath.trim()) {
                // 用户自己的 cookies 优先
                args.push('--cookies', cookiesPath.trim());
            } else if (/bilibili\.com|b23\.tv/i.test(url)) {
                // B站：注入匿名 buvid cookie 规避 412（失败则降级为无 cookie）
                try {
                    const biliCookieFile = await this.getBilibiliCookies();
                    if (biliCookieFile) args.push('--cookies', biliCookieFile);
                } catch (e) {
                    console.warn('获取B站匿名 cookie 失败（继续尝试无 cookie 请求）:', e.message);
                }
            }
        } catch (error) {
            console.warn('读取网络设置失败:', error.message);
        }
        return args;
    }

    // 获取B站匿名 cookie（buvid3/buvid4），缓存 1 小时
    async getBilibiliCookies() {
        const now = Date.now();
        if (this._biliCookieFile && this._biliCookieTime && (now - this._biliCookieTime) < 3600 * 1000) {
            return this._biliCookieFile;
        }

        const https = require('https');
        const body = await new Promise((resolve, reject) => {
            const req = https.get('https://api.bilibili.com/x/frontend/finger/spi', {
                headers: {
                    'User-Agent': BROWSER_UA,
                    'Referer': 'https://www.bilibili.com/'
                },
                timeout: 10000
            }, (res) => {
                if (res.statusCode !== 200) {
                    res.resume();
                    reject(new Error('HTTP ' + res.statusCode));
                    return;
                }
                let data = '';
                res.on('data', (c) => { data += c; });
                res.on('end', () => resolve(data));
            });
            req.on('timeout', () => req.destroy(new Error('超时')));
            req.on('error', reject);
        });

        const spi = JSON.parse(body);
        if (spi.code !== 0 || !spi.data || !spi.data.b_3 || !spi.data.b_4) {
            throw new Error('spi 接口返回异常');
        }

        // 写成 Netscape 格式 cookies 文件给 yt-dlp
        const cookiePath = path.join(this.tempDir, 'bilibili_cookies.txt');
        const expire = Math.floor(now / 1000) + 365 * 24 * 3600;
        const content = [
            '# Netscape HTTP Cookie File',
            `# Generated by Sakura Echo at ${new Date().toISOString()}`,
            `.bilibili.com\tTRUE\t/\tFALSE\t${expire}\tbuvid3\t${spi.data.b_3}`,
            `.bilibili.com\tTRUE\t/\tFALSE\t${expire}\tbuvid4\t${spi.data.b_4}`
        ].join('\n') + '\n';
        await fs.writeFile(cookiePath, content, 'utf8');

        this._biliCookieFile = cookiePath;
        this._biliCookieTime = now;
        console.log('B站匿名 cookie 已刷新:', cookiePath);
        return cookiePath;
    }

    // ==================== 检查更新（GitHub Releases） ====================

    // 比较语义化版本号：a>b 返回 1，a<b 返回 -1，相等返回 0
    compareVersions(a, b) {
        const pa = String(a || '').split('.').map(n => parseInt(n, 10) || 0);
        const pb = String(b || '').split('.').map(n => parseInt(n, 10) || 0);
        const len = Math.max(pa.length, pb.length);
        for (let i = 0; i < len; i++) {
            const x = pa[i] || 0;
            const y = pb[i] || 0;
            if (x > y) return 1;
            if (x < y) return -1;
        }
        return 0;
    }

    // 查询 GitHub 最新 Release（10 秒超时，失败静默）
    async checkForUpdates() {
        const https = require('https');
        const current = require('./package.json').version;

        const fetchJson = (url, redirectsLeft = 3) => new Promise((resolve, reject) => {
            const req = https.get(url, {
                headers: {
                    'User-Agent': 'SakuraEcho-Updater',
                    'Accept': 'application/vnd.github+json'
                },
                timeout: 10000
            }, (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
                    res.resume();
                    fetchJson(res.headers.location, redirectsLeft - 1).then(resolve, reject);
                    return;
                }
                if (res.statusCode !== 200) {
                    res.resume();
                    reject(new Error(`HTTP ${res.statusCode}`));
                    return;
                }
                let body = '';
                res.on('data', (c) => { body += c; });
                res.on('end', () => {
                    try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
                });
            });
            req.on('timeout', () => { req.destroy(new Error('网络超时')); });
            req.on('error', reject);
        });

        try {
            const release = await fetchJson('https://api.github.com/repos/xuzhili835/MusicPlayer/releases/latest');
            const remote = String(release.tag_name || '').replace(/^v/i, '');
            const hasUpdate = this.compareVersions(remote, current) > 0;
            return {
                success: true,
                hasUpdate,
                current,
                remote,
                url: release.html_url || 'https://github.com/xuzhili835/MusicPlayer/releases',
                notes: (release.body || '').slice(0, 600)
            };
        } catch (error) {
            console.log('检查更新失败（静默）:', error.message);
            return { success: false, error: error.message, current, hasUpdate: false };
        }
    }

    // 启动后静默检查一次更新（联网时），发现新版本通知渲染进程
    scheduleUpdateCheck() {
        setTimeout(async () => {
            try {
                const result = await this.checkForUpdates();
                if (result.success && result.hasUpdate && this.mainWindow && !this.mainWindow.isDestroyed()) {
                    this.mainWindow.webContents.send('update-available', {
                        current: result.current,
                        remote: result.remote,
                        url: result.url
                    });
                }
            } catch (error) { /* 静默 */ }
        }, 8000);
    }

    // 获取视频信息
    async getVideoInfo(url) {
        try {
            // 使用工具管理器获取正确的可执行路径
            const ytdlpPath = await this.toolsManager.getExecutableCommand('yt-dlp');

            if (!ytdlpPath) {
                const diagnosis = await this.toolsManager.diagnoseToolStatus('yt-dlp');
                let errorMsg = 'yt-dlp工具不可用。';

                if (diagnosis.issues.length > 0) {
                    errorMsg += '问题：' + diagnosis.issues.join(', ') + '。';
                }

                if (diagnosis.recommendations.length > 0) {
                    errorMsg += '建议：' + diagnosis.recommendations.join(', ') + '。';
                }

                throw new Error(errorMsg);
            }

            console.log(`使用yt-dlp路径: ${ytdlpPath}`);

            // 异步执行，不阻塞主进程；数组参数避免 shell 引号问题；注入 UA/Referer/代理/cookies
            const networkArgs = await this.getNetworkArgs(url);
            const stdout = await this.executeCommand(
                ['yt-dlp', '--dump-json', '--no-playlist', ...networkArgs, url],
                { timeout: 30000, maxBuffer: 1024 * 1024 * 10, silent: true }
            );

            const videoInfo = JSON.parse(stdout);

            return {
                title: videoInfo.title,
                uploader: videoInfo.uploader,
                duration: videoInfo.duration,
                thumbnail: videoInfo.thumbnail,
                description: videoInfo.description
            };
        } catch (error) {
            console.error('获取视频信息失败:', error);

            if (this.downloadCancelRequested || error.message === '下载已取消') {
                throw new Error('下载已取消');
            }

            // 提供更详细的错误信息
            let errorMessage = '获取视频信息失败：';

            if (error.message.includes('412') || error.message.includes('Precondition Failed')) {
                errorMessage += '被站点风控拦截（HTTP 412），请稍后重试。';
            } else if (error.message.includes('403')) {
                errorMessage += '站点拒绝访问（HTTP 403），可能需要登录或配置 cookies。';
            } else if (error.message.includes('权限')) {
                errorMessage += '权限不足，请检查防病毒软件设置。';
            } else if (error.message.includes('不是内部或外部命令')) {
                errorMessage += 'yt-dlp工具未找到或无法执行。';
            } else if (error.message.includes('timeout') || error.message.includes('超时')) {
                errorMessage += '请求超时，请检查网络连接。';
            } else if (error.message.includes('Private video')) {
                errorMessage += '视频是私有的，无法访问。';
            } else if (error.message.includes('Video unavailable')) {
                errorMessage += '视频不可用或已删除。';
            } else {
                errorMessage += error.message;
            }

            throw new Error(errorMessage);
        }
    }

    // 下载B站视频
    async downloadBilibiliVideo(url, options = {}) {
        // 单任务锁：同一时间只允许一个下载任务
        if (this.downloadInProgress) {
            throw new Error('已有下载任务正在进行中，请等待完成或先取消');
        }
        this.downloadInProgress = true;

        try {
            return await this._doDownload(url, options);
        } finally {
            this.downloadInProgress = false;
        }
    }

    async _doDownload(url, options = {}) {
        try {
            console.log('开始下载视频:', url);

            // 复位取消标志（新一轮下载开始）
            this.downloadCancelRequested = false;

            // 定义总阶段数
            const totalStages = 5;
            let currentStage = 0;

            const sendStage = (description, isComplete = false) => {
                currentStage++;
                this.mainWindow.webContents.send('download-stage-progress', {
                    stage: currentStage,
                    totalStages: totalStages,
                    description,
                    isComplete
                });
            };

            // 阶段 1: 下载音频流（不保留原始视频）
            sendStage('正在下载音频流...');

            // 获取视频信息
            const videoInfo = await this.getVideoInfo(url);
            const cleanTitle = this.cleanFileName(videoInfo.title);

            // 检测是否已下载过（通过source_url）
            const existingSong = await this.database.getSongByUrl(url);
            if (existingSong) {
                throw new Error('歌曲已存在于音乐库');
            }

            // 临时文件路径
            const tempAudioPath = path.join(this.tempDir, `${cleanTitle}_temp.%(ext)s`);

            // 下载最好质量的音频（注入 UA/Referer 规避站点风控，代理/cookies 用于 YouTube）
            const networkArgs = await this.getNetworkArgs(url);
            const downloadCommand = [
                'yt-dlp',
                '--extract-audio',
                '--audio-format', 'best',
                '--audio-quality', '0',
                '--no-keep-video',
                '--output', tempAudioPath,
                '--no-playlist',
                ...networkArgs,
                url
            ];

            // 执行下载
            await this.executeCommand(downloadCommand);

            // 查找下载的文件
            const files = await fs.readdir(this.tempDir);
            const downloadedFile = files.find(file =>
                file.includes(cleanTitle) && file.includes('_temp') &&
                (file.endsWith('.mp3') || file.endsWith('.m4a') || file.endsWith('.webm'))
            );

            if (!downloadedFile) {
                throw new Error('下载的文件未找到');
            }

            const tempFilePath = path.join(this.tempDir, downloadedFile);

            // 阶段 2: 转换为MP3
            sendStage('正在转换为 MP3 格式...');
            const finalPath = await this.convertToMP3(tempFilePath, cleanTitle);

            // 阶段 3: 同步音量
            sendStage('正在同步音量...');

            // 清理临时文件
            try {
                await fs.unlink(tempFilePath);
            } catch (error) {
                console.log('清理临时文件失败:', error);
            }

            // 下载并保存缩略图
            let localThumbnailPath = null;
            if (videoInfo.thumbnail) {
                try {
                    localThumbnailPath = await this.downloadThumbnail(videoInfo.thumbnail, cleanTitle);
                } catch (error) {
                    console.warn('下载缩略图失败:', error);
                }
            }

            // 添加到数据库
            const songData = {
                title: videoInfo.title,
                artist: videoInfo.uploader,
                duration: videoInfo.duration || 0,
                path: finalPath,
                source_url: url,
                thumbnail: localThumbnailPath || videoInfo.thumbnail
            };

            const songId = await this.database.addSong(songData);

            // 自动同步音量
            try {
                const targetLufs = await this.database.getSetting('volume_target_lufs', -16);
                await this.analyzeSongVolume(songId, targetLufs);
            } catch (error) {
                console.log('音量同步失败（不影响下载）:', error.message);
            }

            // 阶段 4: 获取歌词——与右键"获取歌词"同一优先级：
            // ① LRCLIB 在线歌词库（同步歌词质量最高，且比跑 yt-dlp 抓字幕更快）
            // ② 平台字幕（作者字幕优先；B站搬运的机翻自动字幕质量参差，只作兜底）
            // ③ 本地 AI 识别
            // 此前顺序是字幕优先：B站视频多半挂着自动字幕，一命中就保存，
            // 在线库的优质同步歌词反而永远轮不到，且两条链路口径还不一致
            sendStage('正在获取歌词...');
            if (options.getLyrics !== false) {
                let gotLyrics = false;

                // 1) LRCLIB（纯文本版本由对齐管线自动用本地识别补时间轴）
                try {
                    if (this.mainWindow) {
                        this.mainWindow.webContents.send('transcribe-status', '正在匹配在线歌词库...');
                    }
                    const m = await this.lyricsManager.matchOnlineLyrics(videoInfo.title, videoInfo.uploader, videoInfo.duration);
                    if (m && (m.syncedLyrics || m.plainLyrics)) {
                        await this.lyricsManager.saveLyrics(videoInfo.title, m.syncedLyrics || m.plainLyrics, 'lrclib');
                        gotLyrics = true;
                        if (!m.syncedLyrics) {
                            const ts = await this.timestampPlainLyrics(songId);
                            if (ts && ts.success && this.mainWindow) {
                                this.mainWindow.webContents.send('transcribe-status', ts.message);
                            }
                        } else {
                            // 同步歌词：自动校准时间轴（B站搬运常垫前奏/轻微变速，
                            // 时长匹配≠无偏移；与右键获取流程同一处理）
                            try {
                                const a = await this.alignLyrics(songId);
                                if (a && a.success && this.mainWindow) {
                                    this.mainWindow.webContents.send('transcribe-status', a.message);
                                }
                            } catch (alignError) {
                                console.log('自动校准失败（歌词保持在线原轴）:', alignError.message);
                            }
                        }
                    }
                } catch (error) {
                    console.log('在线歌词匹配失败:', error.message);
                }

                // 2) 平台字幕（B站/YouTube 视频自带字幕，非识别）
                if (!gotLyrics) {
                    try {
                        const result = await this.lyricsManager.downloadLyrics(url, videoInfo.title, (progress) => {
                            if (this.mainWindow) {
                                this.mainWindow.webContents.send('lyrics-download-progress', progress);
                            }
                        });
                        gotLyrics = !!result;
                    } catch (error) {
                        console.log('下载字幕失败:', error.message);
                    }
                }

                // 3) 在线与平台都没有 → 本地 AI 识别（模型就绪时）
                if (!gotLyrics) {
                    try {
                        const modelKey = await this.database.getSetting('whisper_model', 'small');
                        if (await this.toolsManager.isWhisperModelDownloaded(modelKey)) {
                            if (this.mainWindow) {
                                this.mainWindow.webContents.send('transcribe-status', '在线无歌词，正在本地 AI 识别...');
                            }
                            this.downloadCancelRequested = false;
                            const transcribed = await this.transcribeSong(songId);
                            if (transcribed && transcribed.success && transcribed.lrc) {
                                await this.lyricsManager.saveLyrics(videoInfo.title, transcribed.lrc, 'whisper');
                                if (this.mainWindow) {
                                    this.mainWindow.webContents.send('transcribe-status', 'AI 歌词识别完成');
                                }
                            }
                        } else if (this.mainWindow) {
                            this.mainWindow.webContents.send('transcribe-status', '未找到歌词（本地识别模型未安装）');
                        }
                    } catch (transcribeError) {
                        console.log('自动 AI 转写失败（不影响下载结果）:', transcribeError.message);
                    }
                }
            }

            // 阶段 5: 完成
            sendStage('下载完成！', true);

            return {
                success: true,
                song: { ...songData, id: songId }
            };

        } catch (error) {
            console.error('下载视频失败:', error);

            // 用户主动取消，直接透传
            if (this.downloadCancelRequested || error.message === '下载已取消') {
                throw new Error('下载已取消');
            }

            // 提供用户友好的错误信息
            let errorMessage = '下载失败：';

            if (error.message.includes('412') || error.message.includes('Precondition Failed')) {
                errorMessage += '被站点风控拦截（HTTP 412）。请稍后重试；若反复出现，可在设置中配置代理。';
            } else if (error.message.includes('403')) {
                errorMessage += '站点拒绝访问（HTTP 403），可能需要登录。可在设置 → 网络与下载 中配置 cookies.txt。';
            } else if (error.message.includes('ffmpeg')) {
                errorMessage += 'ffmpeg工具不可用。请打开"检查控制台"并点击"强制重新下载工具"按钮，然后重试。';
            } else if (error.message.includes('yt-dlp')) {
                errorMessage += 'yt-dlp工具不可用。请打开"检查控制台"并点击"强制重新下载工具"按钮，然后重试。';
            } else if (error.message.includes('权限')) {
                errorMessage += '权限不足。请检查防病毒软件设置，或在"检查控制台"中查看详细信息。';
            } else {
                errorMessage += error.message;
            }

            throw new Error(errorMessage);
        }
    }

    // 转换为MP3格式
    async convertToMP3(inputPath, title) {
        try {
            const outputPath = path.join(this.musicDir, `${title}.mp3`);
            
            const convertCommand = [
                'ffmpeg',
                '-i', inputPath,
                '-codec:a', 'libmp3lame',
                '-b:a', '320k',
                '-y', // 覆盖现有文件
                outputPath
            ];
            
            await this.executeCommand(convertCommand);
            
            return outputPath;
        } catch (error) {
            console.error('转换MP3失败:', error);
            throw error;
        }
    }

    // 执行命令（异步、可取消、带超时）
    // command: ['yt-dlp', ...args]，opts: { timeout, maxBuffer, silent, returnStderr }
    async executeCommand(command, opts = {}) {
        const { timeout = 0, maxBuffer = 50 * 1024 * 1024, silent = false, returnStderr = false } = opts;

        return new Promise(async (resolve, reject) => {
            try {
                // 获取工具的实际可执行路径
                const toolName = command[0];
                let executablePath = await this.toolsManager.getExecutableCommand(toolName);

                if (!executablePath) {
                    console.log(`工具 ${toolName} 不可用，尝试自动下载...`);

                    try {
                        // 尝试自动下载工具
                        await this.toolsManager.downloadTool(toolName);
                        executablePath = await this.toolsManager.getExecutableCommand(toolName);

                        if (!executablePath) {
                            // 获取诊断信息
                            const diagnosis = await this.toolsManager.diagnoseToolStatus(toolName);
                            let errorMsg = `下载失败：${toolName}工具不可用。`;

                            if (diagnosis.issues.length > 0) {
                                errorMsg += `问题：${diagnosis.issues.join(', ')}。`;
                            }

                            if (diagnosis.recommendations.length > 0) {
                                errorMsg += `建议：${diagnosis.recommendations.join(', ')}。`;
                            }

                            // 如果是ffmpeg，提供特殊的错误消息
                            if (toolName === 'ffmpeg') {
                                errorMsg = '下载失败：ffmpeg工具不可用。请打开"检查控制台"并点击"强制重新下载工具"按钮，然后重试。';
                            }

                            reject(new Error(errorMsg));
                            return;
                        }

                        console.log(`工具 ${toolName} 自动下载成功: ${executablePath}`);
                    } catch (downloadError) {
                        console.error(`自动下载 ${toolName} 失败:`, downloadError);
                        reject(new Error(`工具 ${toolName} 不可用且自动下载失败: ${downloadError.message}`));
                        return;
                    }
                }

                // 使用实际的可执行路径
                const actualCommand = [executablePath, ...command.slice(1)];
                console.log('执行命令:', actualCommand.join(' '));

                const child = spawn(actualCommand[0], actualCommand.slice(1), {
                    stdio: ['ignore', 'pipe', 'pipe'],
                    windowsHide: true
                });

                // 注册到下载进程集合（用于取消下载）
                this.downloadProcesses.add(child);

                let stdout = '';
                let stderr = '';
                let killed = false;
                let timer = null;

                if (timeout > 0) {
                    timer = setTimeout(() => {
                        killed = true;
                        try { child.kill(); } catch (e) { /* 忽略 */ }
                    }, timeout);
                }

                child.stdout.on('data', (data) => {
                    stdout += data.toString();
                    if (stdout.length > maxBuffer) {
                        killed = true;
                        try { child.kill(); } catch (e) { /* 忽略 */ }
                    }
                    // 发送进度到渲染进程（dump-json 等静默场景不发送）
                    if (!silent && this.mainWindow) {
                        this.mainWindow.webContents.send('download-progress', {
                            type: 'stdout',
                            data: data.toString()
                        });
                    }
                });

                child.stderr.on('data', (data) => {
                    stderr += data.toString();
                    if (stderr.length > maxBuffer) {
                        killed = true;
                        try { child.kill(); } catch (e) { /* 忽略 */ }
                    }
                    // whisper 的进度（progress = XX%）走 stderr，与 stdout 一起转发进度流
                    if (!silent && this.mainWindow) {
                        this.mainWindow.webContents.send('download-progress', {
                            type: 'stdout',
                            data: data.toString()
                        });
                    }
                });

                child.on('close', (code) => {
                    if (timer) clearTimeout(timer);
                    this.downloadProcesses.delete(child);

                    if (this.downloadCancelRequested) {
                        reject(new Error('下载已取消'));
                        return;
                    }

                    if (code === 0) {
                        resolve(returnStderr ? { stdout, stderr } : stdout);
                    } else if (killed && timeout > 0 && code !== 0) {
                        reject(new Error('命令执行超时'));
                    } else {
                        reject(new Error(`Command failed with code ${code}: ${stderr}`));
                    }
                });

                child.on('error', (error) => {
                    if (timer) clearTimeout(timer);
                    this.downloadProcesses.delete(child);
                    reject(error);
                });

            } catch (error) {
                reject(error);
            }
        });
    }

    // ==================== 音频转歌词（whisper） ====================

    // 音频 → LRC 歌词：ffmpeg 转 16k 单声道 wav → whisper 自动语言识别 → LRC
    async transcribeSong(songId) {
        const song = await this.database.getSongById(songId);
        if (!song) {
            throw new Error('内容不存在');
        }
        if (!fsSync.existsSync(song.path)) {
            throw new Error('音频文件不存在');
        }

        // 1. 检查 whisper 工具（首次使用时下载，约 2MB）
        let whisperPath = await this.toolsManager.getExecutableCommand('whisper');
        if (!whisperPath) {
            if (this.mainWindow) {
                this.mainWindow.webContents.send('transcribe-status', '正在下载语音识别工具（仅首次）...');
            }
            await this.toolsManager.downloadTool('whisper', (progress, downloaded, total) => {
                if (this.mainWindow) {
                    this.mainWindow.webContents.send('whisper-model-progress', {
                        modelKey: '_tool', progress, downloaded, total
                    });
                }
            });
            whisperPath = await this.toolsManager.getExecutableCommand('whisper');
            if (!whisperPath) {
                throw new Error('语音识别工具不可用，请到设置 → AI 歌词识别 中重试下载');
            }
        }

        // 2. 检查模型（模型由用户选择下载）
        const modelKey = await this.database.getSetting('whisper_model', 'small');
        if (!(await this.toolsManager.isWhisperModelDownloaded(modelKey))) {
            return { success: false, modelMissing: true, modelKey };
        }
        const modelPath = this.toolsManager.getWhisperModelPath(modelKey);

        // 3. ffmpeg 转换为 16kHz 单声道 wav（whisper 要求）
        if (this.mainWindow) {
            this.mainWindow.webContents.send('transcribe-status', '正在准备音频...');
        }
        const cleanTitle = this.cleanFileName(song.title);
        const wavPath = path.join(this.tempDir, `${cleanTitle}_temp_transcribe.wav`);
        const outPrefix = path.join(this.tempDir, `${cleanTitle}_temp_transcribe`);
        await this.executeCommand(
            ['ffmpeg', '-i', song.path, '-ar', '16000', '-ac', '1', '-y', wavPath],
            { silent: true }
        );

        // 3.5 VAD 模型（silero 人声检测）：识别前过滤无人声段，纯音乐不再产出 [Muziek] 幻听。
        // 约 0.9MB，首次自动下载；下载失败静默降级为无 VAD 识别，不阻塞流程。
        let vadModelPath = null;
        if (await this.toolsManager.isVadModelDownloaded()) {
            vadModelPath = this.toolsManager.getVadModelPath();
        } else {
            if (this.mainWindow) {
                this.mainWindow.webContents.send('transcribe-status', '正在下载人声检测模型（仅首次，约 1MB）...');
            }
            try {
                await this.toolsManager.downloadVadModel();
                vadModelPath = this.toolsManager.getVadModelPath();
            } catch (error) {
                console.warn('VAD 模型下载失败，本次不启用 VAD:', error.message);
            }
        }

        // 4. whisper 识别（-l auto 多语言自动检测；-olrc 输出歌词；-pp 输出进度百分比）
        try {
            if (this.mainWindow) {
                this.mainWindow.webContents.send('transcribe-status', '正在识别（耗时取决于音频长度与模型规格）...');
            }
            this.downloadCancelRequested = false;
            const whisperArgs = [
                // 更稳定的 beam search + 零温度解码，减少歌曲伴奏导致的幻听和错词。
                // -ml 40 字符兜底上限：VAD 找不到停顿的连唱段不至于整段挤一行。
                '-m', modelPath, '-f', wavPath, '-l', 'auto',
                '-bs', '5', '-bo', '5', '-tp', '0', '-ml', '40'
            ];
            if (vadModelPath) {
                // VAD 停顿切句（跟随自然停顿，而非硬编码合并）：
                // -vsd 500 = 停顿 ≥500ms 才切行——换气（一两百毫秒）不切，
                // 唱完一句的停顿才切，切出的行即歌词整句。无 VAD 时降级为仅 -ml 截断。
                whisperArgs.push('-vm', vadModelPath, '-vsd', '500');
            }
            whisperArgs.push('-olrc', '-of', outPrefix, '-pp');
            await this.executeCommand(['whisper', ...whisperArgs], { silent: false });

            // 5. 读取 LRC 结果
            const lrcPath = outPrefix + '.lrc';
            const lrcContent = await fs.readFile(lrcPath, 'utf8');

            if (!lrcContent.trim()) {
                return { success: false, error: '未能识别出内容（音频可能没有人声）' };
            }

            return { success: true, lrc: lrcContent };
        } finally {
            // 6. 清理临时文件（wav + lrc）
            await fs.unlink(wavPath).catch(() => {});
            await fs.unlink(outPrefix + '.lrc').catch(() => {});
            await fs.unlink(outPrefix + '.txt').catch(() => {});
            await fs.unlink(outPrefix + '.srt').catch(() => {});
            await fs.unlink(outPrefix + '.json').catch(() => {});
            await fs.unlink(outPrefix + '.tsv').catch(() => {});
        }
    }

    // ==================== 歌词智能对齐（逐句校准） ====================

    // 在线歌词与本地音源版本不一致时会错位。做法（专业管线）：
    // 用已下载的最小模型转写本地整首 → 与在线歌词逐句模糊配对
    // （bigram Dice 相似度 + ±10s 时间窗防副歌错配）→ 配对句的时间戳
    // 直接改写为本地演唱时刻（句首精确切换），未配对句按全局偏移中位数平移。
    // 防错配：至少 2 对、全局偏移超过 ±5s 视为版本不同放弃。
    async alignLyrics(songId) {
        const song = await this.database.getSongById(songId);
        if (!song) return { success: false, error: '内容不存在' };
        if (!fsSync.existsSync(song.path)) return { success: false, error: '音频文件不存在' };

        const got = await this.lyricsManager.getLyrics(song.title);
        if (!got.success) return { success: false, error: '还没有歌词，请先获取歌词' };
        const lrcLines = this.lyricsManager.parseLrcContent(got.lyrics);
        if (!lrcLines || !lrcLines.length) {
            return { success: false, error: '歌词内容为空' };
        }
        // 纯文本歌词（在线库只查到无时间轴版本）：自动转本地加时间戳管线
        if (lrcLines[0].time === null) {
            return await this.timestampPlainLyrics(songId);
        }

        if (this.mainWindow) {
            this.mainWindow.webContents.send('transcribe-status', '逐句校准：正在逐句比对时间轴...');
        }
        const { wavLines, error } = await this.quickTranscribeWav(song, '逐句校准');
        if (error) {
            if (error === 'cancelled') return { success: false, cancelled: true };
            return { success: false, error };
        }

        try {
            // 配对 + 偏移计算（时长差 <2s 判同版本只做全局微移；结构差异才分段）
            const aligned = this.lyricsManager.computeAlignedTimes(lrcLines, wavLines, song.duration);
            if (aligned.error) {
                return { success: false, error: aligned.error };
            }
            await this.lyricsManager.writeAlignedLyrics(song.title, got.lyrics, aligned.alignedTimes, aligned.median);

            const globalNote = Math.abs(aligned.median) < 0.15 ? '整体无偏移' : `整体偏移 ${aligned.median.toFixed(1)}s 已修正`;
            return {
                success: true,
                offsetMs: Math.round(aligned.median * 1000),
                pairs: aligned.pairs,
                message: `已逐句校准 ${aligned.pairs}/${aligned.total} 句（${globalNote}）`
            };
        } catch (error) {
            console.error('歌词对齐失败:', error);
            return { success: false, error: error.message };
        }
    }

    // 给纯文本歌词加时间轴：在线库只查到无时间轴版本时，用本地 whisper 的
    // 演唱时刻配时间戳。保留在线的文本（比本地识别准），只取本地的时间
    async timestampPlainLyrics(songId) {
        const song = await this.database.getSongById(songId);
        if (!song) return { success: false, error: '内容不存在' };
        if (!fsSync.existsSync(song.path)) return { success: false, error: '音频文件不存在' };

        const got = await this.lyricsManager.getLyrics(song.title);
        if (!got.success) return { success: false, error: '还没有歌词' };
        const plainLines = this.lyricsManager.parseLrcContent(got.lyrics);
        if (!plainLines || !plainLines.length || plainLines[0].time !== null) {
            return { success: false, error: '歌词已有时间轴' };
        }

        const { wavLines, error } = await this.quickTranscribeWav(song, '添加时间轴');
        if (error) {
            if (error === 'cancelled') return { success: false, cancelled: true };
            return { success: false, error };
        }

        try {
            // 合成：文本用在线的（准确），行拆分与时间用本地的（跟演唱走）
            const merged = this.lyricsManager.mergePlainWithWav(plainLines, wavLines);
            const need = Math.max(3, Math.ceil(plainLines.length * 0.25));
            if (merged.matched < need) {
                return { success: false, error: `在线歌词与本地识别对不上（只配对上 ${merged.matched}/${plainLines.length} 句），未添加时间轴` };
            }
            await this.lyricsManager.writeMergedLyrics(song.title, got.lyrics, merged.lines);
            const splitNote = merged.lines.length > plainLines.length
                ? `，已按演唱拆分为 ${merged.lines.length} 行` : '';
            return {
                success: true,
                pairs: merged.matched,
                message: `已用本地识别为在线歌词添加时间轴（${merged.matched}/${plainLines.length} 句对齐${splitNote}）`
            };
        } catch (error) {
            console.error('纯文本加时间戳失败:', error);
            return { success: false, error: error.message };
        }
    }

    // 快速整首转写（逐句校准 / 纯文本加时间戳共用）：VAD 跳过间奏。
    // 返回 { wavLines } 或 { error }（'cancelled' 表示用户取消），临时文件自动清理。
    // 模型用用户当前设置的规格（一般人只装一个，且转写质量直接决定
    // 校准/加时间戳质量）；当前规格未装时回退 base → tiny
    async quickTranscribeWav(song, purpose) {
        const whisperPath = await this.toolsManager.getExecutableCommand('whisper');
        if (!whisperPath) return { error: '语音识别工具不可用' };

        let modelKey = await this.database.getSetting('whisper_model', 'small');
        if (!(await this.toolsManager.isWhisperModelDownloaded(modelKey))) {
            for (const k of ['base', 'tiny']) {
                if (await this.toolsManager.isWhisperModelDownloaded(k)) { modelKey = k; break; }
            }
        }
        const modelPath = this.toolsManager.getWhisperModelPath(modelKey);

        // 整首转写（逐句校准需要全篇；VAD 会跳过间奏，比名义时长快）
        if (this.mainWindow) {
            this.mainWindow.webContents.send('transcribe-status', `${purpose}：本地快转写整首（${modelKey} 模型）...`);
        }
        const cleanTitle = this.cleanFileName(song.title);
        const wavPath = path.join(this.tempDir, `${cleanTitle}_align_temp.wav`);
        const outPrefix = path.join(this.tempDir, `${cleanTitle}_align_temp`);
        try {
            // 清掉上次可能残留的产物：whisper 若失败，readFile 会拿到旧 LRC，
            // 用陈旧时间轴配对（表现为"几秒就完成"且时间轴不准）
            for (const ext of ['.lrc', '.txt', '.srt', '.json', '.tsv']) {
                await fs.unlink(outPrefix + ext).catch(() => {});
            }
            this.downloadCancelRequested = false;
            await this.executeCommand(
                ['ffmpeg', '-i', song.path, '-ar', '16000', '-ac', '1', '-y', wavPath],
                { silent: true }
            );

            const args = ['-m', modelPath, '-f', wavPath, '-l', 'auto', '-bs', '5', '-bo', '5', '-tp', '0', '-ml', '40'];
            if (await this.toolsManager.isVadModelDownloaded()) {
                args.push('-vm', this.toolsManager.getVadModelPath(), '-vsd', '500');
            }
            args.push('-olrc', '-of', outPrefix);
            await this.executeCommand(['whisper', ...args], { silent: true });

            let wavLrc = null;
            try { wavLrc = await fs.readFile(outPrefix + '.lrc', 'utf8'); } catch (e) { /* 无产物 */ }
            if (!wavLrc) return { error: '快速识别失败，请重试' };
            const wavLines = this.lyricsManager.parseLrcContent(wavLrc);
            if (!wavLines || !wavLines.length) {
                return { error: '未能识别出人声' };
            }
            return { wavLines };
        } catch (error) {
            if (this.downloadCancelRequested) return { error: 'cancelled' };
            console.error('快速转写失败:', error);
            return { error: error.message };
        } finally {
            await fs.unlink(wavPath).catch(() => {});
            for (const ext of ['.lrc', '.txt', '.srt', '.json', '.tsv']) {
                await fs.unlink(outPrefix + ext).catch(() => {});
            }
        }
    }

    // 清理文件名
    cleanFileName(fileName) {
        if (!fileName) return 'untitled';
        return fileName
            .replace(/[<>:"/\\|?*]/g, '_')
            .replace(/\s+/g, '_')
            .substring(0, 100);
    }

    // 智能解析文件名元数据：剥装饰性前缀/曲号，按 "A - B" 拆出 艺术家/标题
    // 例："【4K Hi-Res】ヨルシカ - 春泥棒 [MV].mp3" → 艺术家: ヨルシカ, 标题: 春泥棒
    parseFileNameMeta(fileName) {
        let stem = path.basename(fileName, path.extname(fileName)).trim();

        // 循环剥掉开头成串的装饰段：【..】[..](..)「..」 等
        let prev = '';
        while (prev !== stem) {
            prev = stem;
            stem = stem.replace(/^[【\[(「『][^】\])」』]*[】\])」』]\s*/, '').trim();
        }

        // 剥掉曲号前缀："01. " "01 - " "01_" "Track 01 - "
        stem = stem.replace(/^track\s*\d+[\s._-]*/i, '');
        stem = stem.replace(/^\d{1,3}[\s._-]+\s*/, '').trim();

        // 剥掉结尾的发行标注：(Official MV) [Live] 【MV】［PV］（full） 等（含全角括号）
        stem = stem.replace(/[\s._-]*[（(【\[［「『]?(official|mv|music\s*video|live|pv|ncop|nced|full)[^）)】\]」』]*[）)】\]」］』]*\s*$/i, '').trim();

        // 按分隔符拆艺术家与标题：支持 "A - B"、"A – B"、"A_-_B"（B站转存的下划线风格）
        const parts = stem.split(/\s*_+[-–—]_+\s*|\s+[-–—]\s+/);
        if (parts.length >= 2 && parts[0].trim() && parts.slice(1).join(' - ').trim()) {
            return {
                artist: parts[0].trim(),
                title: parts.slice(1).join(' - ').trim()
            };
        }

        return { artist: '', title: stem || path.basename(fileName, path.extname(fileName)) };
    }

    // 音频元数据提取
    async extractAudioMetadata(filePath) {
        // 文件名智能解析结果（作为标签缺失时的兜底）
        const parsed = this.parseFileNameMeta(filePath);

        try {
            const metadata = await parseFile(filePath);
            const common = metadata.common || {};
            const format = metadata.format || {};

            return {
                title: common.title || parsed.title,
                artist: common.artist || common.albumartist || parsed.artist,
                album: common.album || '',
                duration: Math.round(format.duration) || 0,
                path: filePath,
                source_url: null,
                thumbnail: null,
                video_path: null
            };
        } catch (error) {
            console.error('提取音频元数据失败:', filePath, error);
            // 提取失败时用文件名解析结果
            return {
                title: parsed.title,
                artist: parsed.artist,
                album: '',
                duration: 0,
                path: filePath,
                source_url: null,
                thumbnail: null,
                video_path: null
            };
        }
    }

    // 分析歌曲音量（EBU R128）
    async analyzeSongVolume(songId, targetLufs = -16) {
        try {
            // 获取歌曲信息
            const song = await this.database.getSongById(songId);
            if (!song) {
                throw new Error('歌曲不存在');
            }

            console.log(`开始分析音量: ${song.title} (${song.path})`);

            // 检查文件是否存在
            if (!fsSync.existsSync(song.path)) {
                throw new Error('音频文件不存在');
            }

            // 使用 FFmpeg 的 ebur128 滤镜分析音量
            // 异步执行（execSync 会阻塞整个主进程，导致界面卡死）
            const result = await this.executeCommand(
                ['ffmpeg', '-i', song.path, '-filter_complex', 'ebur128', '-f', 'null', '-'],
                { maxBuffer: 50 * 1024 * 1024, silent: true, returnStderr: true }
            );

            // 合并 stdout/stderr（ffmpeg 的 ebur128 输出主要在 stderr）
            const fullOutput = ((result && result.stdout) || '') + '\n' + ((result && result.stderr) || '');

            console.log('FFmpeg 输出长度:', fullOutput.length);

            // 解析 FFmpeg 输出，提取 Integrated loudness 值
            // 格式：
            // Summary:
            //   Integrated loudness:
            //     I:          -6.8 LUFS

            let integratedLoudness = null;

            // 使用更精确的正则表达式匹配 Summary 部分
            const summaryPattern = /Summary:[\s\S]*?Integrated loudness:[\s\S]*?I:\s+([-\d]+\.?\d*)\s+LUFS/is;
            const match = fullOutput.match(summaryPattern);

            if (match && match[1]) {
                integratedLoudness = parseFloat(match[1]);
                console.log('✓ 解析成功:', integratedLoudness, 'LUFS');
            } else {
                console.error('❌ 正则匹配失败');
                console.log('--- 调试信息 ---');
                console.log('包含 Summary:', fullOutput.includes('Summary'));
                console.log('包含 Integrated loudness:', fullOutput.includes('Integrated loudness'));
                console.log('包含 "I:":', fullOutput.includes('I:'));

                // 尝试简单的查找
                const simpleMatch = fullOutput.match(/I:\s+(-?\d+\.?\d*)\s+LUFS/i);
                if (simpleMatch) {
                    integratedLoudness = parseFloat(simpleMatch[1]);
                    console.log('✓ 简单模式成功:', integratedLoudness);
                }
            }

            if (integratedLoudness === null || isNaN(integratedLoudness)) {
                console.error('❌ 无法解析音量分析结果');
                console.log('--- 输出内容（最后2000字符）---');
                console.log(fullOutput.slice(-2000));
                console.log('--- 输出结束 ---');
                return {
                    success: false,
                    error: '无法解析音量分析结果',
                    songId: songId
                };
            }

            // 计算增益值（目标响度 - 实际响度）
            const volumeGain = targetLufs - integratedLoudness;

            console.log(`音量分析完成:`);
            console.log(`  实际响度: ${integratedLoudness.toFixed(1)} LUFS`);
            console.log(`  目标响度: ${targetLufs} LUFS`);
            console.log(`  需要增益: ${volumeGain > 0 ? '+' : ''}${volumeGain.toFixed(1)} dB`);

            // 更新数据库（保存增益值和原始响度）
            await this.database.updateSongVolumeGain(songId, volumeGain, integratedLoudness);

            return {
                success: true,
                songId: songId,
                integratedLoudness: integratedLoudness,
                volumeGain: volumeGain,
                targetLufs: targetLufs
            };

        } catch (error) {
            console.error('音量分析失败:', error);
            return {
                success: false,
                error: error.message,
                songId: songId
            };
        }
    }



    // 删除歌曲及其文件
    async deleteSongWithFile(songId) {
        try {
            // 首先获取歌曲信息
            const song = await this.database.getSongById(songId);
            
            if (!song) {
                throw new Error('歌曲不存在');
            }
            
            console.log('准备删除歌曲:', {
                id: song.id,
                title: song.title,
                path: song.path,
                thumbnail: song.thumbnail
            });

            // 播放停止由渲染进程在调用删除前自行处理（音频元素在渲染进程，能释放文件句柄）
            
            // 删除音频文件
            let fileDeleteResult = false;
            if (song.path) {
                try {
                    // 检查文件是否存在
                    const exists = await this.fileExists(song.path);
                    console.log('文件是否存在:', exists, song.path);
                    
                    if (exists) {
                        // 尝试多次删除，处理文件被占用的情况
                        let deleteAttempts = 0;
                        const maxAttempts = 3;
                        
                        while (deleteAttempts < maxAttempts) {
                            try {
                                await fs.unlink(song.path);
                                console.log(`✅ 已删除音频文件: ${song.path}`);
                                fileDeleteResult = true;
                                break;
                            } catch (unlinkError) {
                                deleteAttempts++;
                                console.warn(`删除文件失败，尝试次数: ${deleteAttempts}/${maxAttempts}`, unlinkError.message);
                                
                                if (deleteAttempts < maxAttempts) {
                                    // 等待一段时间后重试
                                    await new Promise(resolve => setTimeout(resolve, 500));
                                } else {
                                    throw unlinkError;
                                }
                            }
                        }
                    } else {
                        console.log(`⚠️ 文件不存在，跳过删除: ${song.path}`);
                        // 文件不存在也算删除成功
                        fileDeleteResult = true;
                    }
                } catch (error) {
                    console.error('❌ 删除音频文件失败:', error);
                    // 如果是权限问题或文件被占用，尝试标记为待删除
                    if (error.code === 'EBUSY' || error.code === 'EACCES') {
                        console.log('文件可能被占用，将在应用重启后重试删除');
                        // 可以在这里实现一个待删除文件列表的机制
                    }
                }
            } else {
                console.log('⚠️ 歌曲路径为空');
            }
            
            // 删除数据库记录
            const result = await this.database.removeSong(songId);
            console.log('数据库删除结果:', result);
            
            // 删除对应的歌词文件
            try {
                await this.lyricsManager.deleteLyrics(song.title);
                console.log(`✅ 已删除歌词文件: ${song.title}`);
            } catch (error) {
                console.error('❌ 删除歌词文件失败:', error);
            }
            
            // 删除缩略图文件
            let thumbnailDeleteResult = false;
            if (song.thumbnail) {
                try {
                    thumbnailDeleteResult = await this.deleteThumbnail(song.thumbnail, song.title);
                } catch (error) {
                    console.error('❌ 删除缩略图失败:', error);
                }
            }
            
            // 返回详细的删除结果
            return {
                success: result,
                fileDeleted: fileDeleteResult,
                thumbnailDeleted: thumbnailDeleteResult,
                databaseDeleted: result,
                songPath: song.path,
                thumbnailPath: song.thumbnail
            };
            
        } catch (error) {
            console.error('❌ 删除歌曲失败:', error);
            throw error;
        }
    }

    // 检查文件是否存在
    async fileExists(filePath) {
        try {
            await fs.access(filePath);
            return true;
        } catch (error) {
            return false;
        }
    }

    // 检查歌曲文件状态
    async checkSongsFileStatus() {
        const songs = await this.database.getAllSongs();
        const missingFiles = [];
        for (const song of songs) {
            if (song.path) {
                try {
                    const exists = await this.fileExists(song.path);
                    if (!exists) {
                        missingFiles.push({
                            id: song.id,
                            title: song.title,
                            path: song.path
                        });
                    }
                } catch (error) {
                    console.error('检查文件状态失败:', song.path, error);
                    missingFiles.push({
                        id: song.id,
                        title: song.title,
                        path: song.path,
                        error: error.message
                    });
                }
            }
        }
        return missingFiles;
    }

    // 清理缺失的歌曲文件
    async cleanMissingSongs() {
        const missingFiles = await this.checkSongsFileStatus();
        let cleanedCount = 0;
        
        for (const missing of missingFiles) {
            console.log(`清理缺失文件记录: ${missing.title} - ${missing.path}`);
            try {
                // 删除数据库记录，而不是删除文件
                await this.database.removeSong(missing.id);
                console.log(`✅ 已删除数据库记录: ${missing.title}`);
                cleanedCount++;
            } catch (error) {
                console.error('清理数据库记录失败:', missing.title, error);
            }
        }
        
        return {
            totalMissing: missingFiles.length,
            cleanedCount: cleanedCount,
            missingFiles: missingFiles
        };
    }

    // 检查单个文件状态
    async checkFileStatus(filePath) {
        try {
            const exists = await this.fileExists(filePath);
            let result = {
                filePath: filePath,
                exists: exists,
                error: null
            };
            
            if (exists) {
                try {
                    const stats = await fs.stat(filePath);
                    result.size = stats.size;
                    result.modifiedTime = stats.mtime;
                    result.createdTime = stats.birthtime;
                } catch (error) {
                    console.error('获取文件详细信息失败:', error);
                    result.error = `无法获取文件详细信息: ${error.message}`;
                }
            }
            
            return result;
        } catch (error) {
            return {
                filePath: filePath,
                exists: false,
                error: error.message
            };
        }
    }

    // 清理孤立的音乐文件和缩略图（启动时执行）
    async cleanupOrphanedFiles() {
        try {
            console.log('开始清理孤立文件...');
            
            // 获取数据库中的所有歌曲
            const songs = await this.database.getAllSongs();
            const dbPaths = new Set(songs.map(song => song.path).filter(path => path));
            const dbThumbnails = new Set();
            
            // 收集所有有效的缩略图路径
            songs.forEach(song => {
                if (song.thumbnail) {
                    if (song.thumbnail.startsWith('/') || song.thumbnail.includes(':\\')) {
                        // 本地缩略图路径
                        dbThumbnails.add(song.thumbnail);
                    } else if (song.thumbnail.startsWith('http')) {
                        // 根据URL生成可能的本地路径
                        const cleanTitle = this.cleanFileName(song.title);
                        const possibleExtensions = ['.jpg', '.jpeg', '.png', '.webp'];
                        possibleExtensions.forEach(ext => {
                            dbThumbnails.add(path.join(this.thumbnailsDir, `${cleanTitle}${ext}`));
                        });
                    }
                }
            });
            
            let totalCleanedCount = 0;
            
            // 清理孤立的音频文件
            try {
                const musicFiles = await fs.readdir(this.musicDir);
                const orphanedMusicFiles = [];
                
                for (const file of musicFiles) {
                    const filePath = path.join(this.musicDir, file);
                    
                    // 检查是否是音频文件
                    if (this.isAudioFile(file) && !dbPaths.has(filePath)) {
                        orphanedMusicFiles.push(filePath);
                    }
                }
                
                // 删除孤立的音频文件
                for (const orphanedFile of orphanedMusicFiles) {
                    try {
                        await fs.unlink(orphanedFile);
                        console.log(`✅ 已删除孤立音频文件: ${orphanedFile}`);
                        totalCleanedCount++;
                    } catch (error) {
                        console.error(`❌ 删除孤立音频文件失败: ${orphanedFile}`, error);
                    }
                }
            } catch (error) {
                console.warn('扫描音乐目录失败:', error);
            }
            
            // 清理孤立的缩略图文件
            try {
                if (await this.fileExists(this.thumbnailsDir)) {
                    const thumbnailFiles = await fs.readdir(this.thumbnailsDir);
                    const orphanedThumbnails = [];
                    
                    for (const file of thumbnailFiles) {
                        const filePath = path.join(this.thumbnailsDir, file);
                        
                        // 检查是否是图片文件且不在数据库中
                        if (this.isImageFile(file) && !dbThumbnails.has(filePath)) {
                            orphanedThumbnails.push(filePath);
                        }
                    }
                    
                    // 删除孤立的缩略图文件
                    for (const orphanedThumbnail of orphanedThumbnails) {
                        try {
                            await fs.unlink(orphanedThumbnail);
                            console.log(`✅ 已删除孤立缩略图: ${orphanedThumbnail}`);
                            totalCleanedCount++;
                        } catch (error) {
                            console.error(`❌ 删除孤立缩略图失败: ${orphanedThumbnail}`, error);
                        }
                    }
                }
            } catch (error) {
                console.warn('扫描缩略图目录失败:', error);
            }
            
            if (totalCleanedCount > 0) {
                console.log(`✨ 清理完成，删除了 ${totalCleanedCount} 个孤立文件`);
            } else {
                console.log('✅ 没有发现孤立文件');
            }
            
        } catch (error) {
            console.error('清理孤立文件失败:', error);
        }
    }

    // 判断是否是音频文件
    isAudioFile(filename) {
        const audioExtensions = ['.mp3', '.m4a', '.wav', '.flac', '.aac', '.ogg', '.wma'];
        const ext = path.extname(filename).toLowerCase();
        return audioExtensions.includes(ext);
    }

    // 判断是否是图片文件
    isImageFile(filename) {
        const imageExtensions = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg'];
        const ext = path.extname(filename).toLowerCase();
        return imageExtensions.includes(ext);
    }

    // 删除缩略图文件
    async deleteThumbnail(thumbnailPath, songTitle) {
        try {
            // 如果是URL，说明缩略图存储在本地thumbnails目录
            if (thumbnailPath.startsWith('http')) {
                // 根据歌曲标题生成本地缩略图路径
                const possibleExtensions = ['.jpg', '.jpeg', '.png', '.webp'];
                const cleanTitle = this.cleanFileName(songTitle);
                
                for (const ext of possibleExtensions) {
                    const localPath = path.join(this.thumbnailsDir, `${cleanTitle}${ext}`);
                    if (await this.fileExists(localPath)) {
                        await fs.unlink(localPath);
                        console.log(`✅ 已删除缩略图文件: ${localPath}`);
                        return true;
                    }
                }
                console.log(`⚠️ 未找到本地缩略图文件: ${cleanTitle}`);
                return false;
            } else if (thumbnailPath.startsWith('/') || thumbnailPath.includes(':\\')) {
                // 绝对路径，直接删除
                if (await this.fileExists(thumbnailPath)) {
                    await fs.unlink(thumbnailPath);
                    console.log(`✅ 已删除缩略图文件: ${thumbnailPath}`);
                    return true;
                } else {
                    console.log(`⚠️ 缩略图文件不存在: ${thumbnailPath}`);
                    return false;
                }
            } else {
                console.log(`⚠️ 无法识别的缩略图路径格式: ${thumbnailPath}`);
                return false;
            }
        } catch (error) {
            console.error('删除缩略图失败:', error);
            throw error;
        }
    }

    // 下载缩略图
    async downloadThumbnail(thumbnailUrl, songTitle) {
        try {
            const https = require('https');
            const http = require('http');
            
            // 创建thumbnails目录
            await fs.mkdir(this.thumbnailsDir, { recursive: true });
            
            // 生成本地文件名
            const extension = path.extname(new URL(thumbnailUrl).pathname) || '.jpg';
            const filename = `${this.cleanFileName(songTitle)}${extension}`;
            const localPath = path.join(this.thumbnailsDir, filename);
            
            // 选择合适的协议
            const client = thumbnailUrl.startsWith('https:') ? https : http;
            
            return new Promise((resolve, reject) => {
                const request = client.get(thumbnailUrl, (response) => {
                    if (response.statusCode === 200) {
                        const writeStream = require('fs').createWriteStream(localPath);
                        response.pipe(writeStream);
                        
                        writeStream.on('finish', () => {
                            console.log(`✅ 缩略图保存成功: ${localPath}`);
                            resolve(localPath);
                        });
                        
                        writeStream.on('error', (error) => {
                            console.error('写入缩略图文件失败:', error);
                            reject(error);
                        });
                    } else {
                        reject(new Error(`下载缩略图失败，状态码: ${response.statusCode}`));
                    }
                });
                
                request.on('error', (error) => {
                    console.error('下载缩略图请求失败:', error);
                    reject(error);
                });
                
                request.setTimeout(10000, () => {
                    request.destroy();
                    reject(new Error('下载缩略图超时'));
                });
            });
        } catch (error) {
            console.error('下载缩略图失败:', error);
            throw error;
        }
    }

    // 清理资源
    async cleanup() {
        try {
            console.log('开始清理应用资源...');
            
            // 关闭所有窗口
            if (this.lyricsWindow && !this.lyricsWindow.isDestroyed()) {
                this.lyricsWindow.destroy();
                this.lyricsWindow = null;
            }
            
            if (this.mainWindow && !this.mainWindow.isDestroyed()) {
                this.mainWindow.destroy();
                this.mainWindow = null;
            }
            
            // 关闭数据库连接
            if (this.database && this.database.isInitialized) {
                await this.database.close();
            }
            
            console.log('应用资源清理完成');
        } catch (error) {
            console.error('清理过程中出现错误:', error);
            throw error;
        }
    }
}

// 创建应用实例
const app_instance = new BiliMusicPlayer();

module.exports = app_instance;
