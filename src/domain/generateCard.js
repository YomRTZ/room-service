const { randomInt } = require('node:crypto');

function sampleColumn(min, max) {
  const values = Array.from({ length: max - min + 1 }, (_, index) => min + index);
  for (let index = values.length - 1; index > 0; index -= 1) {
    const swapIndex = randomInt(index + 1);
    [values[index], values[swapIndex]] = [values[swapIndex], values[index]];
  }
  return values.slice(0, 5).sort((left, right) => left - right);
}

function generateCard() {
  const columns = [
    sampleColumn(1, 15),
    sampleColumn(16, 30),
    sampleColumn(31, 45),
    sampleColumn(46, 60),
    sampleColumn(61, 75),
  ];

  const rows = Array.from({ length: 5 }, (_, row) =>
    columns.map((column) => column[row])
  );
  rows[2][2] = 'FREE';
  return rows;
}

module.exports = generateCard;
