import assert from 'node:assert/strict';

export async function checkPage({ evaluate, navigate }, url) {
  await navigate(url + 'index.html');
  for (const name of ['runChecks', 'runWidthChecks', 'runEmailChecks', 'runPageChecks',
    'runBlurChecks', 'runShadowFocusChecks', 'runStickyChecks', 'runLineChecks', 'runFieldChecks', 'runClaudeChecks', 'runOverlayChecks']) {
    const result = await evaluate(name + '()');
    const rows = Array.isArray(result);
    const failed = rows ? result.filter(r => r.failCount) : result.failed;
    const count = rows ? result.reduce((sum, r) => sum + r.tested, 0) : result.passed;
    assert.deepEqual(failed, [], name + ': ' + JSON.stringify(failed));
    assert(count > 0, name + ' ran no checks');
    console.log('✓', name, count);
  }
  await navigate(url + 'docs.html');
  const d = await evaluate('runDocsChecks()');
  assert(d.tagged && d.stillTaggedWhileTyping && !d.peerTagged && !d.peerHasTransition, 'Docs cursor ownership');
  assert.equal(d.transition.duration, 300);
  assert(d.transition.easing.startsWith('linear('));
  assert(d.leftAt[0] === 0 && d.leftAt[50] > 50 && d.leftAt[50] < d.leftAt[150] && d.leftAt[300] === 100);
  assert.deepEqual(d.ownCaret, { width: '4px', color: 'rgb(255, 0, 170)' });
  assert.deepEqual(d.peerCaret, { width: '2px', color: 'rgb(232, 113, 10)' });
  assert(d.rainbowMoves && d.blinkOff === 'none' && d.blinkOn === 'docs-blink', 'Docs color and blink');
  assert(!d.transitionWhileScrolling && d.transitionAfterScrolling, 'Docs scroll behavior');
  assert.deepEqual(d.offCaret, { width: '2px', color: 'rgb(0, 0, 0)' });
  assert.equal(d.offTransition, false);
  console.log('✓ runDocsChecks');
}
