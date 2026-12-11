import { nativeImage } from '../host/platform/index.ts';
import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { runNativeHelper } from './native-helper.js';
import { requestWindowInfoDaemon } from './native-helper-daemon.js';
import { hasMacPermission } from './utils/macos-permissions.js';
const WINDOW_INFO_HELPER = 'window_info';
export const STELLA_CAPTURE_EXCLUDED_TITLE_PREFIXES = ['Stella Overlay'];
const WINDOW_INFO_POINT_CACHE_MS = 200;
const WINDOW_INFO_POINT_CACHE_MAX = 256;
const windowInfoPointCache = new Map();
const windowInfoPointInFlight = new Map();
const windowInfoPointKey = (x, y, options) => `${Math.round(x)},${Math.round(y)}|${(options?.excludePids ?? []).join(',')}|${(options?.excludeTitlePrefixes ?? []).join(',')}`;
const excludePidsArg = (options) => options?.excludePids?.length
    ? `--exclude-pids=${options.excludePids.join(',')}`
    : null;
const excludeTitlePrefixesArg = (options) => options?.excludeTitlePrefixes?.length
    ? `--exclude-title-prefixes=${options.excludeTitlePrefixes.join(',')}`
    : null;
const exclusionArgs = (options) => [excludePidsArg(options), excludeTitlePrefixesArg(options)].filter((arg) => Boolean(arg));
const parseWindowInfoJson = (stdout) => {
    try {
        const info = JSON.parse(stdout);
        if (!info || typeof info !== 'object' || info.error)
            return null;
        return info;
    }
    catch {
        return null;
    }
};
const resolveWindowInfoAtPoint = async (x, y, options) => {
    const tokens = [String(x), String(y), ...exclusionArgs(options)];
    const daemonResponse = await requestWindowInfoDaemon(tokens);
    if (daemonResponse !== undefined) {
        return parseWindowInfoJson(daemonResponse);
    }
    return queryWindowInfo(x, y, options);
};
const queryWindowInfo = (x, y, options) => {
    return new Promise((resolve) => {
        const args = [String(x), String(y)];
        args.push(...exclusionArgs(options));
        void runNativeHelper(WINDOW_INFO_HELPER, args, {
            timeout: 3000,
            onError: (error) => {
                console.warn('window_info failed', error);
            },
        }).then((stdout) => {
            if (!stdout) {
                resolve(null);
                return;
            }
            try {
                const info = JSON.parse(stdout);
                if (info.error) {
                    resolve(null);
                    return;
                }
                resolve(info);
            }
            catch {
                resolve(null);
            }
        });
    });
};
export const getWindowInfoAtPoint = (x, y, options) => {
    const key = windowInfoPointKey(x, y, options);
    const now = performance.now();
    const cached = windowInfoPointCache.get(key);
    if (cached && cached.expiresAt > now) {
        return Promise.resolve(cached.value);
    }
    if (cached)
        windowInfoPointCache.delete(key);
    const inFlight = windowInfoPointInFlight.get(key);
    if (inFlight) {
        return inFlight;
    }
    const promise = resolveWindowInfoAtPoint(x, y, options);
    windowInfoPointInFlight.set(key, promise);
    return promise
        .then((value) => {
        windowInfoPointCache.set(key, {
            expiresAt: performance.now() + WINDOW_INFO_POINT_CACHE_MS,
            value,
        });
        if (windowInfoPointCache.size > WINDOW_INFO_POINT_CACHE_MAX) {
            const pruneNow = performance.now();
            for (const [k, entry] of windowInfoPointCache) {
                if (entry.expiresAt <= pruneNow) {
                    windowInfoPointCache.delete(k);
                }
            }
            if (windowInfoPointCache.size > WINDOW_INFO_POINT_CACHE_MAX) {
                const oldest = windowInfoPointCache.keys().next().value;
                if (oldest !== undefined)
                    windowInfoPointCache.delete(oldest);
            }
        }
        return value;
    })
        .finally(() => {
        windowInfoPointInFlight.delete(key);
    });
};
const safeParseJson = (raw) => {
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : null;
    }
    catch {
        return null;
    }
};
const shotTokens = (x, y, options) => {
    const tokens = ['--shot', String(x), String(y)];
    tokens.push(...exclusionArgs(options));
    return tokens;
};
const buildWindowCaptureFromShot = (data) => {
    if (!data || data.error || !data.image || !data.bounds)
        return null;
    return {
        windowInfo: {
            title: typeof data.title === 'string' ? data.title : '',
            process: typeof data.process === 'string' ? data.process : '',
            pid: typeof data.pid === 'number' ? data.pid : 0,
            bounds: data.bounds,
            axTree: null,
        },
        screenshot: {
            dataUrl: data.image,
            width: typeof data.imageWidth === 'number'
                ? data.imageWidth
                : data.bounds.width,
            height: typeof data.imageHeight === 'number'
                ? data.imageHeight
                : data.bounds.height,
        },
        axTree: null,
    };
};
const runWindowShotWin32 = async (tokens) => {
    const daemonResponse = await requestWindowInfoDaemon(tokens);
    if (daemonResponse !== undefined) {
        const built = buildWindowCaptureFromShot(safeParseJson(daemonResponse));
        if (built)
            return built;
    }
    const stdout = await runNativeHelper(WINDOW_INFO_HELPER, tokens, {
        timeout: 5000,
        onError: () => { },
    });
    if (!stdout)
        return null;
    return buildWindowCaptureFromShot(safeParseJson(stdout));
};
const captureWindowScreenshotWin32 = (x, y, options) => runWindowShotWin32(shotTokens(x, y, options));
export const captureWindowScreenshot = async (x, y, options) => {
    if (!hasMacPermission('screen'))
        return null;
    if (process.platform === 'win32') {
        return captureWindowScreenshotWin32(x, y, options);
    }
    const capturePath = () => path.join(tmpdir(), `stella_cap_${randomBytes(8).toString('hex')}.png`);
    const captureArgs = (tempPath) => [
        String(x),
        String(y),
        `--screenshot=${tempPath}`,
        ...exclusionArgs(options),
    ];
    // Ask the long-lived window_info daemon first: macOS attributes each
    // screen capture to the process that made it, and systemstatusd keeps
    // failing to resolve capture processes that have already exited, so a
    // process spawned per screenshot is what we avoid. A daemon from an older
    // helper answers without writing the file; the one-shot covers that.
    const daemonPath = capturePath();
    const daemonCapture = await runWindowCaptureViaDaemon(captureArgs(daemonPath), daemonPath);
    if (daemonCapture)
        return daemonCapture;
    const oneShotPath = capturePath();
    return runWindowCapture(WINDOW_INFO_HELPER, captureArgs(oneShotPath), oneShotPath);
};
const WINDOW_SCREENSHOT_DAEMON_TIMEOUT_MS = 5000;
const runWindowCaptureViaDaemon = async (tokens, tempPath) => {
    const response = await requestWindowInfoDaemon(tokens, WINDOW_SCREENSHOT_DAEMON_TIMEOUT_MS);
    if (response === undefined) {
        fs.unlink(tempPath).catch(() => { });
        return null;
    }
    const info = parseWindowInfoJson(response);
    if (!info) {
        fs.unlink(tempPath).catch(() => { });
        return null;
    }
    return readWindowCaptureFile(info, tempPath);
};
export const captureRegionScreenshotNative = async (x, y, width, height) => {
    if (process.platform !== 'win32')
        return null;
    if (width <= 0 || height <= 0)
        return null;
    const regionArg = `--region=${Math.round(x)},${Math.round(y)},${Math.round(width)},${Math.round(height)}`;
    const daemonResponse = await requestWindowInfoDaemon([regionArg]);
    let data = daemonResponse !== undefined ? safeParseJson(daemonResponse) : null;
    if (!data || !data.image) {
        const stdout = await runNativeHelper(WINDOW_INFO_HELPER, [regionArg], {
            timeout: 5000,
            onError: () => { },
        });
        data = stdout ? safeParseJson(stdout) : null;
    }
    if (!data || data.error || !data.image)
        return null;
    return {
        dataUrl: data.image,
        width: typeof data.imageWidth === 'number'
            ? data.imageWidth
            : Math.round(width),
        height: typeof data.imageHeight === 'number'
            ? data.imageHeight
            : Math.round(height),
    };
};
const HOME_CAPTURE_HELPER = 'home_capture';
const runWindowCapture = async (helperName, args, tempPath) => {
    try {
        const stdout = await runNativeHelper(helperName, args, { timeout: 5000 });
        if (!stdout)
            return null;
        const info = JSON.parse(stdout);
        if (info.error)
            return null;
        return await readWindowCaptureFile(info, tempPath);
    }
    catch {
        return null;
    }
    finally {
        fs.unlink(tempPath).catch(() => { });
    }
};
const parsePngDimensions = (buf) => {
    if (buf.length < 24)
        return null;
    // PNG signature: 89 50 4E 47 0D 0A 1A 0A, followed by IHDR chunk length (4) + "IHDR" (4)
    if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47 ||
        buf[4] !== 0x0d || buf[5] !== 0x0a || buf[6] !== 0x1a || buf[7] !== 0x0a ||
        buf[12] !== 0x49 || buf[13] !== 0x48 || buf[14] !== 0x44 || buf[15] !== 0x52) {
        return null;
    }
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
};
const readWindowCaptureFile = async (info, tempPath) => {
    let pngBuffer;
    try {
        pngBuffer = await fs.readFile(tempPath);
    }
    catch {
        return null;
    }
    finally {
        fs.unlink(tempPath).catch(() => { });
    }
    if (pngBuffer.length === 0)
        return null;
    const pngDims = parsePngDimensions(pngBuffer);
    let size;
    let dataUrl;
    if (pngDims) {
        size = pngDims;
        dataUrl = `data:image/png;base64,${pngBuffer.toString('base64')}`;
    }
    else {
        const image = nativeImage.createFromBuffer(pngBuffer);
        if (image.isEmpty())
            return null;
        size = image.getSize();
        dataUrl = image.toDataURL();
    }
    return {
        windowInfo: info,
        screenshot: { dataUrl, width: size.width, height: size.height },
        axTree: typeof info.axTree === 'string' && info.axTree.trim()
            ? info.axTree
            : null,
    };
};
