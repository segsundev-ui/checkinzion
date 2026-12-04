const isCoordinate = value => Number.isFinite(value) && value >= 0 && value <= 1;
const inputText = /^[A-Za-z0-9 @._+,:\/-]{1,100}$/;
const keyCodes = new Map([['back', '4'], ['enter', '66']]);

export function isAndroidControl(message) {
  switch (message?.type) {
    case 'tap':
      return [message.x, message.y].every(isCoordinate);
    case 'swipe':
      return [message.x, message.y, message.toX, message.toY].every(isCoordinate)
        && Number.isInteger(message.duration) && message.duration >= 80 && message.duration <= 650;
    case 'key':
      return keyCodes.has(message.key);
    case 'text':
      return typeof message.text === 'string' && inputText.test(message.text);
    default:
      return false;
  }
}

export function androidInputArgs(message, { width, height }) {
  const col = x => Math.min(width - 1, Math.floor(x * width)).toString();
  const row = y => Math.min(height - 1, Math.floor(y * height)).toString();
  switch (message.type) {
    case 'tap':
      return ['tap', col(message.x), row(message.y)];
    case 'swipe':
      return ['swipe', col(message.x), row(message.y), col(message.toX), row(message.toY), String(message.duration)];
    case 'key':
      return ['keyevent', keyCodes.get(message.key)];
    case 'text':
      return ['text', message.text.replaceAll(' ', '%s')];
  }
}
