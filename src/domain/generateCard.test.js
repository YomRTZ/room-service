const test = require('node:test');
const assert = require('node:assert/strict');
const generateCard = require('./generateCard');

test('generates a valid 5x5 75-ball Bingo card with a free center', () => {
  const card = generateCard();
  const ranges = [[1, 15], [16, 30], [31, 45], [46, 60], [61, 75]];

  assert.equal(card.length, 5);
  assert.ok(card.every((row) => row.length === 5));
  assert.equal(card[2][2], 'FREE');

  for (let column = 0; column < 5; column += 1) {
    const values = card.map((row) => row[column]).filter((value) => value !== 'FREE');
    const expectedCount = column === 2 ? 4 : 5;
    assert.equal(values.length, expectedCount);
    assert.equal(new Set(values).size, expectedCount);
    for (const value of values) {
      assert.ok(value >= ranges[column][0] && value <= ranges[column][1]);
    }
  }
});
