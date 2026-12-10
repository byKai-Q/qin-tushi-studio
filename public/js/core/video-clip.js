import { t } from '../i18n.js';

function eventOnce(target, name, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const cleanup = () => {
            target.removeEventListener(name, done);
            target.removeEventListener('error', failed);
            signal.removeEventListener('abort', aborted);
        };
        const done = () => { cleanup(); resolve(); };
        const failed = () => { cleanup(); reject(new Error(t('浏览器无法解码视频。', 'The browser could not decode the video.'))); };
        const aborted = () => { cleanup(); reject(signal.reason); };
        target.addEventListener(name, done, { once: true });
        target.addEventListener('error', failed, { once: true });
        signal.addEventListener('abort', aborted, { once: true });
    });
}

function record(stream, candidates, part) {
    const mimeType = candidates.find(type => MediaRecorder.isTypeSupported(type));
    if (!mimeType) throw new Error(t('当前浏览器不支持此素材的本地裁剪编码。', 'This browser does not support local encoding for this media.'));
    const recorder = new MediaRecorder(stream, { mimeType });
    const chunks = [];
    const result = new Promise((resolve, reject) => {
        recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
        recorder.onstop = () => chunks.length ? resolve(new Blob(chunks, { type: recorder.mimeType })) : reject(new Error(part));
        recorder.onerror = () => reject(new Error(part));
    });
    // 等待播放结束后才消费结果，提前报错也不会变成未处理的 Promise。
    void result.catch(() => {});
    return { recorder, result };
}

export function encodeWave(buffer) {
    const channels = buffer.numberOfChannels;
    const sampleBytes = buffer.length * channels * 2;
    if (sampleBytes > 256 * 1024 * 1024 - 44) throw new Error(t('提取的音轨超过 256 MiB，请缩短选段。', 'The extracted audio exceeds 256 MiB. Choose a shorter segment.'));
    const bytes = new ArrayBuffer(44 + sampleBytes);
    const view = new DataView(bytes);
    const chars = (offset, value) => {
        for (let index = 0; index < value.length; index++) view.setUint8(offset + index, value.charCodeAt(index));
    };
    chars(0, 'RIFF');
    view.setUint32(4, sampleBytes + 36, true);
    chars(8, 'WAVE');
    chars(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, channels, true);
    view.setUint32(24, buffer.sampleRate, true);
    view.setUint32(28, buffer.sampleRate * channels * 2, true);
    view.setUint16(32, channels * 2, true);
    view.setUint16(34, 16, true);
    chars(36, 'data');
    view.setUint32(40, sampleBytes, true);
    const data = Array.from({ length: channels }, (_, channel) => buffer.getChannelData(channel));
    let offset = 44;
    for (let sample = 0; sample < buffer.length; sample++) {
        for (const channel of data) {
            const value = Math.max(-1, Math.min(1, channel[sample]));
            view.setInt16(offset, value < 0 ? value * 32768 : value * 32767, true);
            offset += 2;
        }
    }
    return new File([bytes], 'source-audio.wav', { type: 'audio/wav' });
}

/** 只读取用户选中的视频 Blob。在浏览器中按元素的媒体时间采集，避免压低帧率导致片段变速。 */
export async function clipVideoInBrowser(file, { start = 0, end, audioEnd, video = true, audio = false, signal, onProgress, drawFrame } = {}) {
    const player = document.createElement('video');
    const canvas = document.createElement('canvas');
    if (typeof MediaRecorder !== 'function' || (video && typeof canvas.captureStream !== 'function') ||
        (audio && typeof AudioContext !== 'function')) {
        throw new Error(t('当前浏览器不支持本地裁剪或音轨提取。可先使用原视频整段上传。', 'This browser cannot trim video or extract audio. Upload the original clip instead.'));
    }
    const url = URL.createObjectURL(file);
    const recorders = [];
    const streams = [];
    const audioContext = audio ? new AudioContext() : null;
    // 无输出到扬声器；AudioContext 只接本次录制。
    const audioReady = audioContext?.resume();
    void audioReady?.catch(() => {});
    let frameHandle;
    let timer;
    const useVideoCallback = typeof player.requestVideoFrameCallback === 'function';
    player.muted = !audio;
    player.playsInline = true;
    player.preload = 'auto';
    player.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0.01;pointer-events:none;';
    document.body.append(player);
    try {
        const loaded = eventOnce(player, 'loadeddata', signal);
        player.src = url;
        await loaded;
        // MediaRecorder 录制的 WebM 可能缺少头部时长，远端查找一次以让浏览器扫描末尾。
        if (!Number.isFinite(player.duration) && player.seekable.length) {
            const endDiscovered = eventOnce(player, 'seeked', signal);
            player.currentTime = Number.MAX_SAFE_INTEGER;
            await endDiscovered;
        }
        if (!Number.isFinite(player.duration) || start < 0 || start >= player.duration) {
            throw new Error(t('无法识别视频时长或入点超出范围。', 'Unknown video duration or start time outside the clip.'));
        }
        const videoEnd = Math.min(end ?? player.duration, player.duration);
        const sourceAudioEnd = Math.min(audioEnd ?? videoEnd, player.duration);
        if ((video && videoEnd <= start) || (audio && sourceAudioEnd <= start)) throw new Error(t('视频出点必须大于入点。', 'The end time must be after the start time.'));
        if (Math.abs(player.currentTime - start) > 0.001) {
            const sought = eventOnce(player, 'seeked', signal);
            player.currentTime = start;
            await sought;
        }
        await audioReady;
        const clipEnd = Math.max(video ? videoEnd : start, audio ? sourceAudioEnd : start);
        let renderedVideo;
        let renderedAudio;
        const paint = (time = player.currentTime) => {
            if (drawFrame) drawFrame(context, time);
            else context.drawImage(player, 0, 0, canvas.width, canvas.height);
        };
        const context = video ? canvas.getContext('2d') : null;
        if (video) {
            canvas.width = player.videoWidth;
            canvas.height = player.videoHeight;
            paint();
            const stream = canvas.captureStream(0);
            streams.push(stream);
            renderedVideo = record(stream, ['video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8'], t('无法编码裁剪视频。', 'Could not encode the trimmed video.'));
            recorders.push(renderedVideo.recorder);
        }
        if (audio) {
            const source = audioContext.createMediaElementSource(player);
            const destination = audioContext.createMediaStreamDestination();
            source.connect(destination);
            streams.push(destination.stream);
            renderedAudio = record(destination.stream, ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'], t('无法提取源音轨。', 'Could not extract source audio.'));
            recorders.push(renderedAudio.recorder);
        }
        const track = streams[0]?.getVideoTracks()[0];
        const playPromise = player.play();
        recorders.forEach(recorder => recorder.start());
        track?.requestFrame();
        await playPromise;
        await new Promise((resolve, reject) => {
            const cleanup = () => {
                if (useVideoCallback) player.cancelVideoFrameCallback(frameHandle);
                else cancelAnimationFrame(frameHandle);
                player.removeEventListener('ended', done);
                signal.removeEventListener('abort', aborted);
                clearTimeout(timer);
            };
            const done = () => { cleanup(); resolve(); };
            const aborted = () => { cleanup(); reject(signal.reason); };
            const tick = (_now, metadata) => {
                const current = metadata?.mediaTime ?? player.currentTime;
                if (renderedVideo && current < videoEnd) {
                    paint(current);
                    track?.requestFrame();
                } else if (renderedVideo?.recorder.state === 'recording') renderedVideo.recorder.stop();
                if (renderedAudio?.recorder.state === 'recording' && current >= sourceAudioEnd) renderedAudio.recorder.stop();
                onProgress?.(Math.max(0, Math.min(1, (current - start) / (clipEnd - start))));
                if (current >= clipEnd) done();
                else nextFrame();
            };
            const nextFrame = () => {
                frameHandle = useVideoCallback ? player.requestVideoFrameCallback(tick) : requestAnimationFrame(tick);
            };
            signal.addEventListener('abort', aborted, { once: true });
            player.addEventListener('ended', done, { once: true });
            timer = setTimeout(() => {
                cleanup();
                reject(new Error(t('本地裁剪等待超时，请保持页面在前台。', 'Local trimming timed out. Keep this tab in the foreground.')));
            }, (clipEnd - start) * 1000 + 15000);
            if (signal.aborted) aborted();
            else if (player.ended) done();
            else nextFrame();
        });
        player.pause();
        recorders.forEach(recorder => { if (recorder.state === 'recording') recorder.stop(); });
        let videoFile;
        let audioFile;
        if (renderedVideo) {
            const recorded = await renderedVideo.result;
            const format = recorded.type.startsWith('video/mp4') ? 'mp4' : 'webm';
            videoFile = new File([recorded], `trimmed.${format}`, { type: `video/${format}` });
        }
        if (renderedAudio) {
            const recorded = await renderedAudio.result;
            const decoded = await audioContext.decodeAudioData(await recorded.arrayBuffer());
            audioFile = encodeWave(decoded);
        }
        return { videoFile, audioFile };
    } finally {
        player.pause();
        recorders.forEach(recorder => { if (recorder.state === 'recording') recorder.stop(); });
        for (const stream of streams) stream.getTracks().forEach(track => track.stop());
        player.removeAttribute('src');
        player.load();
        player.remove();
        if (audioContext) void audioContext.close().catch(() => {});
        URL.revokeObjectURL(url);
    }
}
