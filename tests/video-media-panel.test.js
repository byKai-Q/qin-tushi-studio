import assert from 'node:assert/strict';
import test from 'node:test';
import { store } from '../public/js/state.js';
import { getVideoMediaDraft, renderVideoMediaPanel, videoMediaTaskInputs } from '../public/js/views/video-media-panel.js';

const image = label => ({ url: `/api/studio/media/${label}.png`, itemId: label, label });
const video = { url: '/api/studio/media/clip.mp4', itemId: 'clip', label: 'clip.mp4' };
const uploadAll = { firstFrame: 'data_url', lastFrame: 'data_url', images: 'data_url', maxImages: 2, videos: 'data_url', maxVideos: 1 };

test('通用视频素材区提供各槽位的本地文件和素材库入口，ComfyUI 入队保留各自的角色', t => {
    const previous = store.videoStageSource;
    t.after(() => { store.videoStageSource = previous; });
    store.videoStageSource = { ...image('first'), width: 832, height: 480 };
    const draft = getVideoMediaDraft({});
    const tail = new Blob(['tail'], { type: 'image/png' });
    draft.lastFrame = [{ blob: tail, label: 'tail.png' }];
    draft.images = [image('reference')];
    draft.videos = [video];

    const html = renderVideoMediaPanel({ draft, settings: uploadAll, isCloud: false });
    for (const key of ['firstFrame', 'lastFrame', 'images', 'videos']) assert.match(html, new RegExp(`data-video-media-slot="${key}"`));
    assert.equal(html.match(/data-video-media-upload/g)?.length, 4);
    assert.equal(html.match(/data-video-media-gallery/g)?.length, 4);
    const { hasMedia, input } = videoMediaTaskInputs(draft, uploadAll, false);
    assert.equal(hasMedia, true);
    assert.equal(input.sourceItemId, 'first');
    assert.equal(input.sourceWidth, 832);
    assert.equal(input.lastFrameBlob, tail);
    assert.deepEqual(input.videoReferenceImages, draft.images);
    assert.deepEqual(input.videoReferenceVideos, draft.videos);
});

test('云端首尾帧素材与参考素材遵循档案模式，原文件留到任务执行时读取', t => {
    const previous = store.videoStageSource;
    t.after(() => { store.videoStageSource = previous; });
    store.videoStageSource = null;
    const draft = getVideoMediaDraft({}, 'provider');
    draft.urls.firstFrame = 'https://example.org/first.png';
    draft.lastFrame = [image('last')];
    draft.images = [image('ref')];
    draft.videos = [video];
    const settings = { ...uploadAll, firstFrame: 'url', lastFrameNeedsFirst: true };

    assert.throws(() => videoMediaTaskInputs(draft, { ...settings, exclusiveFrameReferences: true }, true), /不能同时/);
    assert.throws(() => videoMediaTaskInputs(draft, { ...settings, videos: 'url' }, true), /无法上传已选参考视频/);
    const unavailable = renderVideoMediaPanel({ draft, settings: { ...settings, videos: 'none' }, isCloud: true });
    assert.match(unavailable, /clip\.mp4/);
    const { input } = videoMediaTaskInputs(draft, settings, true);
    assert.equal(input.firstFrameUrl, draft.urls.firstFrame);
    assert.equal(input.lastFrameItemId, 'last');
    assert.deepEqual(input.cloudRefImageInputs, draft.images);
    assert.deepEqual(input.cloudRefVideoInputs, draft.videos);

    draft.urls.firstFrame = '';
    assert.throws(() => videoMediaTaskInputs(draft, settings, true), /也需要首帧/);
});
