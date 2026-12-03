const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const { SerialPort } = require('serialport');
const { spawn, exec } = require('child_process');
const https = require('https');
const fs = require('fs');
const os = require('os');
const http = require('http');

app.disableHardwareAcceleration();

let mainWindow;
let logStream;
let logFilePath = '';
let pythonCmd = 'python';
let serverPort = 8080;

// --- ЛОКАЛЬНЫЙ СЕРВЕР ---
function startLocalServer(callback) {
    const server = http.createServer((req, res) => {
        let reqUrl = req.url.split('?')[0];
        let cleanUrl = reqUrl.startsWith('/') ? reqUrl.substring(1) : reqUrl;
        if (cleanUrl === '') cleanUrl = 'index.html';
        
        if (cleanUrl === 'default.cfg') {
            res.writeHead(200, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
            res.end("");
            return;
        }
        
        let pathsToTry = [
            path.join(app.getAppPath(), 'game', cleanUrl),
            path.join(process.resourcesPath, 'game', cleanUrl),
            path.join(__dirname, 'game', cleanUrl)
        ];
        
        let filePath = pathsToTry.find(p => fs.existsSync(p));

        if (!filePath) {
            console.error(`[SERVER] 404 Not Found: ${cleanUrl}`);
            res.writeHead(404); res.end("Not Found"); return;
        }

        fs.readFile(filePath, (err, data) => {
            if (err) {
                res.writeHead(404); res.end("Not Found"); return;
            }
            const ext = path.extname(filePath).toLowerCase();
            let mimeType = 'application/octet-stream';
            if (ext === '.html') mimeType = 'text/html; charset=utf-8';
            else if (ext === '.js') mimeType = 'text/javascript';
            else if (ext === '.css') mimeType = 'text/css';
            else if (ext === '.wasm') mimeType = 'application/wasm';
            else if (ext === '.zip') mimeType = 'application/zip'; 
            else if (ext === '.mp3') mimeType = 'audio/mpeg'; 
            
            res.writeHead(200, { 'Content-Type': mimeType, 'Access-Control-Allow-Origin': '*' });
            res.end(data);
        });
    });

    server.on('error', (err) => {
        if (err.code === 'EADDRINUSE') {
            logMessage(`Port ${serverPort} is busy, trying next port...`);
            serverPort++;
            server.listen(serverPort);
        } else {
            logMessage(`Server error: ${err.message}`);
            callback();
        }
    });

    server.listen(serverPort, () => {
        logMessage(`Local server started on http://localhost:${serverPort}`);
        callback();
    });
}

// --- ЛОГИ ---
function initLogger() {
    try {
        logFilePath = path.join(app.getPath('userData'), 'debug.log');
        logStream = fs.createWriteStream(logFilePath, { flags: 'a' });
        logMessage(`\n\n=======================================================`);
        logMessage(`--- APP STARTED ${new Date().toLocaleString()} ---`);
        logMessage(`Log file: ${logFilePath}`);
    } catch (err) {}
}

function logMessage(msg) {
    const timestamp = new Date().toISOString();
    const logLine = `[${timestamp}] ${msg}`;
    console.log(logLine);
    if (logStream) logStream.write(logLine + '\n');
}

function createWindow() {
    const iconPath = path.join(app.getAppPath(), 'ico', 'FluxFlasher.ico');
    mainWindow = new BrowserWindow({
        width: 550, height: 750, resizable: true, autoHideMenuBar: true,
        title: "Flux Flasher", icon: iconPath,
        webPreferences: {
            nodeIntegration: true, contextIsolation: false, devTools: true,
            webSecurity: false, allowRunningInsecureContent: true
        }
    });
    mainWindow.loadFile('flasher.html');
    mainWindow.webContents.on('did-finish-load', () => {
        mainWindow.webContents.send('server-port', serverPort);
    });
    mainWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
        logMessage(`[UI] ${message}`);
    });
}

app.whenReady().then(() => {
    initLogger();
    startLocalServer(() => {
        createWindow();
    });
});

// --- УМНЫЙ ПОИСК PYTHON (ИГНОРИРУЕТ ЗАГЛУШКУ STORE) ---
async function findPython() {
    const username = os.userInfo().username;
    const possiblePaths = [
        `C:\\Users\\${username}\\AppData\\Local\\Programs\\Python\\Python314\\python.exe`,
        `C:\\Users\\${username}\\AppData\\Local\\Programs\\Python\\Python313\\python.exe`,
        `C:\\Users\\${username}\\AppData\\Local\\Programs\\Python\\Python312\\python.exe`,
        `C:\\Users\\${username}\\AppData\\Local\\Programs\\Python\\Python311\\python.exe`,
        `C:\\Users\\${username}\\AppData\\Local\\Programs\\Python\\Python310\\python.exe`,
        `C:\\Program Files\\Python314\\python.exe`,
        `C:\\Program Files\\Python313\\python.exe`,
        `C:\\Program Files\\Python312\\python.exe`,
        `C:\\Program Files\\Python311\\python.exe`,
        `C:\\Program Files\\Python310\\python.exe`
    ];

    // 1. Проверяем стандартные пути установки (самый надежный способ)
    for (const p of possiblePaths) {
        if (fs.existsSync(p)) {
            return p;
        }
    }

    // 2. Проверяем PATH, но фильтруем Microsoft Store
    try {
        const whereResult = await new Promise((resolve, reject) => {
            exec('where python', (error, stdout) => error ? reject(error) : resolve(stdout));
        });
        if (whereResult) {
            const paths = whereResult.split('\n');
            for (const p of paths) {
                const cleanPath = p.trim();
                if (cleanPath && !cleanPath.toLowerCase().includes('windowsapps')) {
                    return cleanPath;
                }
            }
        }
    } catch (e) { /* Next */ }

    // 3. Проверяем команды python/python3 (но если они выдают заглушку, то это не поможет, поэтому возвращаем null)
    return null; 
}

async function checkEsptool() {
    return new Promise((resolve) => {
        exec(`"${pythonCmd}" -m esptool version`, (error) => resolve(!error));
    });
}

function installEsptool() {
    return new Promise((resolve) => {
        logMessage(`Installing esptool via: "${pythonCmd}" -m pip install esptool`);
        const child = spawn('cmd.exe', [
            '/c', `"${pythonCmd}" -m pip install --upgrade esptool`
        ], { stdio: 'ignore' });

        let finished = false;
        const timer = setTimeout(() => {
            if (!finished) {
                logMessage('esptool installation timed out.');
                try { child.kill(); } catch (e) {}
                resolve({ ok: false, reason: 'timeout' });
            }
        }, 300 * 1000);

        child.on('close', (code) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            logMessage(`esptool installation completed (code ${code}).`);
            resolve({ ok: code === 0, reason: `code ${code}` });
        });

        child.on('error', (err) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            logMessage(`esptool installation error: ${err.message}`);
            resolve({ ok: false, reason: err.message });
        });
    });
}

// --- IPC ОБРАБОТЧИКИ ---
ipcMain.handle('get-ports', async () => {
    try {
        const ports = await SerialPort.list();
        return ports.map(p => ({ path: p.path, name: p.friendlyName || p.path }));
    } catch (err) {
        return [];
    }
});

ipcMain.handle('get-log-path', () => logFilePath);

ipcMain.handle('check-environment', async (event) => {
    logMessage('Environment check (Python + esptool)...');
    const foundPython = await findPython();
    
    if (!foundPython) {
        logMessage('Python not found!');
        return { 
            success: false, 
            errorType: 'NO_PYTHON',
            message: 'Python не найден! Скачайте и установите Python с python.org (обязательно поставьте галочку "Add Python to PATH").' 
        };
    }
    
    pythonCmd = foundPython; 
    logMessage(`Python found: ${pythonCmd}`);
    
    let hasEsptool = await checkEsptool();
    
    if (!hasEsptool) {
        logMessage('esptool not found. Attempting installation...');
        event.sender.send('env-status', 'Installing esptool library...');
        
        await installEsptool();
        
        hasEsptool = await checkEsptool();
        
        if (hasEsptool) {
            logMessage('esptool installed successfully.');
            return { success: true, message: 'esptool installed successfully!' };
        } else {
            logMessage('esptool still not available after installation attempt.');
            return { 
                success: false, 
                errorType: 'NO_ESPTOOL',
                message: 'Не удалось установить esptool. Проверьте интернет. Попробуйте вручную: pip install esptool' 
            };
        }
    }
    logMessage('Environment ready!');
    return { success: true, message: 'All ready!' };
});

ipcMain.handle('fetch-firmware-list', async (event, url) => {
    return new Promise((resolve, reject) => {
        https.get(url, (response) => {
            if (response.statusCode === 301 || response.statusCode === 302) {
                return https.get(response.headers.location, (res) => {
                    let data = '';
                    res.on('data', chunk => data += chunk);
                    res.on('end', () => {
                        try { resolve(JSON.parse(data)); } catch(e) { reject(new Error('JSON Error')); }
                    });
                }).on('error', reject);
            }
            if (response.statusCode !== 200) return reject(new Error(`Server error: ${response.statusCode}`));
            let data = '';
            response.on('data', chunk => data += chunk);
            response.on('end', () => {
                try { resolve(JSON.parse(data)); } catch(e) { reject(new Error('JSON Error')); }
            });
        }).on('error', reject);
    });
});

ipcMain.handle('fetch-authors-list', async (event, url) => {
    return new Promise((resolve, reject) => {
        https.get(url, (response) => {
            if (response.statusCode === 301 || response.statusCode === 302) {
                return https.get(response.headers.location, (res) => {
                    let data = '';
                    res.on('data', chunk => data += chunk);
                    res.on('end', () => {
                        try { resolve(JSON.parse(data)); } catch(e) { reject(new Error('JSON Error')); }
                    });
                }).on('error', reject);
            }
            if (response.statusCode !== 200) return reject(new Error(`Server error: ${response.statusCode}`));
            let data = '';
            response.on('data', chunk => data += chunk);
            response.on('end', () => {
                try { resolve(JSON.parse(data)); } catch(e) { reject(new Error('JSON Error')); }
            });
        }).on('error', reject);
    });
});

ipcMain.handle('download-file', async (event, { url, isExtra = false, defaultName = 'firmware.bin' }) => {
    return new Promise((resolve, reject) => {
        let targetPath;
        if (isExtra) targetPath = path.join(app.getPath('downloads'), defaultName);
        else targetPath = path.join(os.tmpdir(), `flux_firmware_${Date.now()}.bin`);
        
        const file = fs.createWriteStream(targetPath);
        
        https.get(url, (response) => {
            if (response.statusCode === 301 || response.statusCode === 302) {
                return https.get(response.headers.location, (res) => handleResponse(res));
            }
            handleResponse(response);
        }).on('error', (err) => { 
            fs.unlink(targetPath, () => {}); 
            reject(err);
        });
        
        function handleResponse(response) {
            if (response.statusCode !== 200) return reject(new Error(`Server error: ${response.statusCode}`));
            const totalSize = parseInt(response.headers['content-length'], 10);
            let downloadedSize = 0;
            
            response.on('data', (chunk) => {
                downloadedSize += chunk.length;
                if (totalSize) event.sender.send('download-progress', { percent: Math.round((downloadedSize / totalSize) * 100) });
            });
            
            response.pipe(file);
            file.on('finish', () => { file.close(); resolve(targetPath); });
        }
    });
});

ipcMain.on('flash-device', (event, { port, filePath, chip, flashAddr }) => {
    logMessage(`\n>>> FLASHING STARTED <<<`);
    logMessage(`Port: ${port}, File: ${filePath}, Chip: ${chip || 'auto'}, Addr: ${flashAddr || '0x0'}`);
    logMessage(`Using Python: ${pythonCmd}`);
    
    if (!fs.existsSync(filePath)) {
        return event.reply('flash-result', { ok: false, error: 'File not found' });
    }
    
    const args = [
        '-m', 'esptool',
        '--port', port,
        '--baud', '921600'
    ];
    if (chip) args.push('--chip', chip);
    args.push('write_flash', '-z', flashAddr || '0x0', filePath);
    
    const child = spawn(`"${pythonCmd}"`, args, { shell: true }); 
    
    let outputBuffer = '';
    
    child.stdout.on('data', (data) => {
        const text = data.toString();
        outputBuffer += text;
        logMessage(`[ESPTOOL] ${text.trim()}`);
        
        const matches = [...outputBuffer.matchAll(/(\d+(?:\.\d+)?)\s*%/g)];
        if (matches.length > 0) {
            const lastMatch = matches[matches.length - 1];
            const percent = Math.floor(parseFloat(lastMatch[1]));
            event.reply('flash-progress', percent);
        }
        
        if (outputBuffer.includes('Hard resetting') || outputBuffer.includes('Hash of data verified')) {
            event.reply('flash-result', { ok: true });
        }
    });
    
    child.stderr.on('data', (data) => {
        const errText = data.toString();
        if (errText.includes('warning') || errText.includes('deprecated')) return;
        logMessage(`[ESPTOOL ERROR] ${errText.trim()}`);
    });
    
    child.on('close', (code) => {
        logMessage(`esptool process finished with code: ${code}`);
        if (code !== 0) {
            if (outputBuffer.includes('No serial data received') || outputBuffer.includes('Failed to connect')) {
                event.reply('flash-result', { 
                    ok: false, 
                    error: 'Board is not responding. Connect it while holding the "<" button. If that does not help, hold BOOT, press RST, release BOOT.' 
                });
            } else {
                event.reply('flash-result', { ok: false, error: `esptool error (code ${code}).` });
            }
        }
    });
    
    child.on('error', (err) => {
        event.reply('flash-result', { ok: false, error: 'Failed to launch Python.' });
    });
});
