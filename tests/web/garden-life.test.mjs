import assert from 'node:assert/strict';
import test from 'node:test';
import '../../web/avatar-preview/v4/garden-life.js';

const { drawBird, plants } = globalThis.PsycheGarden;
function capture(draw) {
  const commands = [], stack = [];
  const ctx = { globalAlpha: 1,
    save() { stack.push(this.globalAlpha); },
    restore() { this.globalAlpha = stack.pop(); },
    createLinearGradient() { return { addColorStop() {} }; },
  };
  for (const method of ['moveTo','lineTo','quadraticCurveTo','translate','scale','rotate','beginPath','fill','stroke']) {
    ctx[method] = (...args) => {
      assert.ok(args.every(Number.isFinite));
      commands.push([method,...args]);
    };
  }
  draw(ctx);
  assert.equal(ctx.globalAlpha,1);
  assert.equal(stack.length,0);
  return commands;
}

const anchors = { lake:[56,761], forest:[120,761], fog:[128,765], dawn:[96,765], sunset:[96,859] };
for (const [kind,[x,y]] of Object.entries(anchors)) {
  test(kind + ' vegetation stays rooted under changing wind and is deterministic after re-entry', () => {
    const sample = (t, w) => capture(ctx => plants(ctx,kind,t,w));
    const rest = sample(1.85,0), gust = sample(1.85,1);
    // Only the stalk's first moveTo touches the soil. The lower leaflets
    // pass near it too, but are expected to move with the rachis.
    const fern = kind === 'forest' || kind === 'fog';
    const bases = commands => commands.filter(([method],i) =>
      method === 'moveTo' && commands[i-1][0] === 'beginPath' &&
      (fern ? commands[i+2][0] === 'stroke' : commands[i+3][0] === 'fill'));
    assert.equal(bases(rest).length, fern ? 10 : 42);
    for (const [,px,py] of bases(rest)) assert.ok(Math.abs(px-x)<40 && Math.abs(py-y)<6);
    assert.deepEqual(bases(rest),bases(gust));
    assert.notDeepEqual(rest, gust);
    assert.notDeepEqual(rest, sample(2.85,0));
    assert.deepEqual(rest, sample(1.85,0));
    assert.deepEqual(gust, sample(1.85,2));
  });
}
test('birds can bank or glide without accumulating drift, face either direction and honour paused time', () => {
  const bird = { x: 432, v: -34, size: 11, ph: .32, fl: 7.4 };
  const sample = (t, b) => capture(ctx => drawBird(ctx,b,t,246,'rgba(242,246,243,.82)'));
  const rest = sample(1,bird);
  assert.deepEqual(rest, sample(1,bird));
  assert.notDeepEqual(rest, sample(1.16,bird));
  assert.ok(rest.find(([method]) => method === 'scale')[1] < 0);
  assert.ok(sample(1,{ ...bird, speed: 34 }).find(([method]) => method === 'scale')[1] > 0);
  assert.equal(bird.x,432);
});
test('no vegetation is painted over unrelated scenes', () => {
  for (const scene of ['urban','night','room','city','snow','dian','hills','rain','rainy']) {
    assert.deepEqual(capture(ctx => plants(ctx,scene,1,1)),[]);
  }
});
