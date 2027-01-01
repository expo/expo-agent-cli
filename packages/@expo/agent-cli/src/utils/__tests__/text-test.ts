import { outputTail } from '../text';

describe(outputTail, () => {
  it(`should keep the last lines, which hold the result`, () => {
    expect(outputTail('one\ntwo\nthree\nfour\n', 2)).toBe('three\nfour');
  });

  it(`should drop the color codes and the blank lines of a terminal`, () => {
    expect(outputTail('\u001b[32mdone\u001b[0m\n\n\n', 2)).toBe('done');
  });

  it(`should return an empty string for no output`, () => {
    expect(outputTail('', 5)).toBe('');
  });
});
