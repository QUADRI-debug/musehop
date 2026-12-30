const test = require('node:test');
const assert = require('node:assert/strict');
const { score, pickBest, searchTerms } = require('../src/core/match');

const t = (title, artist, duration = 200, isrc = null) => ({ id: title, title, artists: [].concat(artist), duration, isrc });
const same = (a, b) => assert.ok(pickBest(a, [b]), `${a.title} should match ${b.title} (${score(a, b)})`);
const differs = (a, b) => assert.equal(pickBest(a, [b]), null, `${a.title} should not match ${b.title}`);

test('the same recording ID always wins', () => {
  const want = t('Hey Jude', 'The Beatles', 429, 'GBUM71505902');
  const exact = t('Hey Jude (Remastered 2015)', 'The Beatles', 429, 'gbum71505902');
  assert.equal(pickBest(want, [t('Hey Jude', 'The Beatles', 429, 'X'), exact]), exact);
});

test('different spellings of one song match', () => {
  same(t('Hey Jude - Remastered 2015', 'The Beatles', 429), t('Hey Jude (Remastered 2015)', 'Beatles', 430));
  same(t('Déjà Vu', 'Beyoncé'), t('Deja Vu (feat. JAY-Z)', 'Beyonce'));
  same(t('Under Pressure', ['Queen', 'David Bowie']), t('Under Pressure', 'Queen & David Bowie'));
  same(t('Don’t Stop Me Now', 'Queen'), t("Don't Stop Me Now", 'Queen'));
  same(t('群青', 'YOASOBI'), t('群青', 'YOASOBI'));
  same(t('(I Can’t Get No) Satisfaction', 'The Rolling Stones'), t("(I Can't Get No) Satisfaction - Mono", 'The Rolling Stones'));
});

test('other versions, artists and songs do not match', () => {
  differs(t('Fix You', 'Coldplay', 295), t('Fix You (Live)', 'Coldplay', 295));
  differs(t('Fix You (Live)', 'Coldplay', 295), t('Fix You', 'Coldplay', 295));
  differs(t('One More Time', 'Daft Punk'), t('One More Time (Remix)', 'Daft Punk'));
  differs(t('Hello', 'Adele'), t('Hello', 'Lionel Richie'));
  differs(t('Hey Jude', 'The Beatles', 429), t('Hey Jude', 'The Beatles', 239));
  differs(t('Intro', 'The xx'), t('Islands', 'The xx'));
});

test('"Live" as part of a real title is not a live version', () => {
  same(t('Live Forever', 'Oasis'), t('Live Forever (Remastered)', 'Oasis'));
});

test('search terms drop remaster noise but keep the version', () => {
  assert.deepEqual(searchTerms(t('Hey Jude - Remastered 2015', 'The Beatles')), { title: 'Hey Jude', artist: 'The Beatles' });
  assert.equal(searchTerms(t('Fix You (Live)', 'Coldplay')).title, 'Fix You Live');
});
