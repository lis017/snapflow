export function dateContextFeatures(before, after) {
  const features = new Set();
  for (const context of [before.slice(-40), after.slice(0, 40)]) {
    const letters = context.normalize('NFC').replace(/[^\p{L}\s]/gu, ' ').replace(/\s+/gu, ' ').trim();
    for (const word of letters.split(' ')) {
      const padded = '^' + word + '$';
      for (const size of [2, 3]) {
        for (let offset = 0; offset + size <= padded.length; offset++) {
          features.add(padded.slice(offset, offset + size));
        }
      }
    }
  }
  features.delete('^$');
  return features;
}
