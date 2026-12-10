import assert from 'node:assert/strict';
import test from 'node:test';
import { agentTaskProgress, isLiveAgentTask, mergeAgentTask } from '../public/js/agent-task-cards.js';

test('后台任务的轮询旧消息不能回退 SSE 最新进度或重开终态任务', () => {
    const action = { action_id: 'action', created_at: 10, updated_at: 20, status: 'running' };
    const completed = { ...action, updated_at: 30, status: 'completed', media: [{ id: 'one' }] };
    assert.equal(mergeAgentTask(completed, action, { snapshot: true }), completed);
    assert.equal(mergeAgentTask(completed, { ...action, updated_at: 31 }), completed);
    assert.equal(mergeAgentTask(completed, { ...action, updated_at: 30, status: 'failed' }, { snapshot: true }), completed);
    const reviewed = mergeAgentTask(completed, { action_id: 'action', status: 'completed', updated_at: 32, review_status: 'completed' });
    assert.deepEqual(reviewed.media, completed.media);
    assert.equal(isLiveAgentTask(reviewed), false);
    assert.equal(isLiveAgentTask({ ...completed, review_status: 'running' }), true);
});

test('下载汇报实际字节，采样按当前节点进度显示，完成后隐藏运行进度', () => {
    assert.equal(agentTaskProgress({ status: 'running', progress: { received_bytes: 2048, total_bytes: 8192 } }).percent, 25);
    assert.equal(agentTaskProgress({ status: 'running', progress: { received_bytes: 2048, total_bytes: null } }).percent, null);
    assert.deepEqual(agentTaskProgress({ status: 'running', progress: { title: 'KSampler', value: 3, max: 6 } }), {
        detail: 'KSampler · 3 / 6', percent: 50,
    });
    assert.deepEqual(agentTaskProgress({ status: 'completed', progress: { received_bytes: 2048, total_bytes: 8192 } }), {
        detail: '', percent: null,
    });
});
