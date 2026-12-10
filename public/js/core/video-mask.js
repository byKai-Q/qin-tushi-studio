export function maskCenter(pixels, width, height) {
    let weight = 0;
    let x = 0;
    let y = 0;
    for (let row = 0; row < height; row++) {
        for (let col = 0; col < width; col++) {
            const value = pixels[(row * width + col) * 4];
            weight += value;
            x += value * col;
            y += value * row;
        }
    }
    return weight ? { x: x / weight, y: y / weight } : null;
}

export function videoMaskPlacements(keyframes, time) {
    const rightIndex = keyframes.findIndex(frame => frame.time >= time);
    const right = keyframes[rightIndex];
    const left = keyframes[rightIndex - 1];
    if (!left || !right || time === right.time) {
        return [{ frame: right || keyframes.at(-1), opacity: 1, x: 0, y: 0 }];
    }
    const mix = (time - left.time) / (right.time - left.time);
    const from = left.center || right.center || { x: 0, y: 0 };
    const to = right.center || from;
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    return [
        { frame: left, opacity: 1 - mix, x: dx * mix, y: dy * mix },
        { frame: right, opacity: mix, x: -dx * (1 - mix), y: -dy * (1 - mix) },
    ];
}

export async function prepareVideoMaskPainter(keyframes) {
    const sample = document.createElement('canvas');
    const context = sample.getContext('2d', { willReadFrequently: true });
    const frames = await Promise.all(keyframes.map(async frame => {
        const image = new Image();
        image.src = frame.dataUrl;
        await image.decode();
        sample.width = image.naturalWidth;
        sample.height = image.naturalHeight;
        context.drawImage(image, 0, 0);
        const rgba = context.getImageData(0, 0, sample.width, sample.height);
        return { ...frame, image, center: maskCenter(rgba.data, sample.width, sample.height) };
    }));
    return (ctx, time) => {
        const { width, height } = ctx.canvas;
        ctx.save();
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, width, height);
        // 左右关键帧先移动到同一插值中心，再按权重叠加灰度。
        ctx.globalCompositeOperation = 'lighter';
        for (const { frame, opacity, x, y } of videoMaskPlacements(frames, time)) {
            ctx.globalAlpha = opacity;
            ctx.drawImage(frame.image, x * width / frame.image.naturalWidth, y * height / frame.image.naturalHeight, width, height);
        }
        ctx.restore();
    };
}
