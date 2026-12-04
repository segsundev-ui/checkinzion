const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

export function screenMime(frame) {
  if (frame.length >= 24 && frame.subarray(0, PNG.length).equals(PNG)) return 'image/png';
  if (frame.length >= 4 && frame[0] === 0xff && frame[1] === 0xd8
    && frame.at(-2) === 0xff && frame.at(-1) === 0xd9) return 'image/jpeg';
}
