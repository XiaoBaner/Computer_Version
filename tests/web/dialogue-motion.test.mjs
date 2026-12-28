import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captionPatch, dialogueCue, speakingLevel } from '../../web/avatar-preview/v4/dialogue-motion.mjs';

const lines = (...states) => ({ lines: states.map(status => ({ status })) });
const speaking = {
  state:'speaking', playback:'["t1","s1"]', replyProgress:lines('started'),
  mouth:'wide', mouthLevel:.64, voiceQueued:true, connected:true,
};

test('server speaking and queued audio cannot start the talking effect', () => {
  assert.equal(dialogueCue({ state:'preparing' }, true), 'thinking');
  assert.equal(dialogueCue({ state:'streaming', streaming:true }, true), 'writing');
  assert.equal(dialogueCue({ state:'tts_preparing' }, true), 'buffering');
  assert.equal(dialogueCue({ ...speaking, playback:null }, true), 'buffering');
  assert.equal(dialogueCue({ ...speaking, replyProgress:lines() }, true), 'buffering');
  assert.equal(dialogueCue(speaking, true), 'speaking');
  // Playback ended resets view.state to listening even if another sentence is queued.
  const pause = { ...speaking, playback:null, state:'listening', replyProgress:lines('ended') };
  assert.equal(dialogueCue(pause, true), 'pause');
  assert.equal(dialogueCue({ ...pause, voiceQueued:false, state:'ready' }, true), 'finished');
});

test('mute, silent replies, errors and cancellations do not announce live speech', () => {
  assert.equal(dialogueCue({ state:'speaking', streamText:'你好' }, false), 'caption');
  assert.equal(dialogueCue({ state:'speaking', replyProgress:lines('shown') }, true), 'caption');
  assert.equal(dialogueCue({ state:'ready', replyProgress:lines('ended','failed') }, true), 'degraded');
  assert.equal(dialogueCue({ ...speaking, state:'interrupted' }, true), 'interrupted');
  assert.equal(dialogueCue({ ...speaking, connected:false }, true), 'offline');
  assert.equal(dialogueCue({ state:'listening', replyProgress:{ interrupted:true } }, true), 'listening');
});

test('visible meter tracks the measured aperture and returns immediately to rest', () => {
  assert.equal(speakingLevel(speaking), .64);
  assert.equal(speakingLevel({ ...speaking, mouthLevel:3 }), 1);
  for (const patch of [{ playback:null }, { mouth:'closed' }, { mouthLevel:NaN }, { mouth:'pressed' },
      { state:'interrupting' }, { state:'interrupted' }, { connected:false }, { state:'closing' }]) {
    assert.equal(speakingLevel({ ...speaking, ...patch }), 0);
  }
});

test('caption updates retain the prefix, replace corrected text and clear prior turns', () => {
  const prev = { turn:'a', text:'天气' };
  assert.equal(captionPatch(prev, 'a', '天气'), null);
  assert.deepEqual(captionPatch(prev, 'a', '天气真好。'), { append:true, value:'真好。' });
  assert.deepEqual(captionPatch(prev, 'a', '天色'), { append:false, value:'天色' });
  assert.deepEqual(captionPatch(prev, 'b', '天气真好。'), { append:false, value:'天气真好。' });
  assert.deepEqual(captionPatch(prev, 'a', ''), { append:false, value:'' });
});
