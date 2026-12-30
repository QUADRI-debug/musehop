/** Errors whose message is written for the person using the app. */
class AppError extends Error {
  constructor(message, code = 'APP') {
    super(message);
    this.code = code;
  }
}
/** The saved login no longer works. */
class AuthError extends AppError {
  constructor(message) { super(message, 'AUTH'); }
}
/** The service refuses further requests for a while; retrying now is pointless. */
class QuotaError extends AppError {
  constructor(message) { super(message, 'QUOTA'); }
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw new AppError('Stopped.', 'STOPPED');
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AppError('Stopped.', 'STOPPED'));
    const onAbort = () => { clearTimeout(timer); reject(new AppError('Stopped.', 'STOPPED')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

module.exports = { AppError, AuthError, QuotaError, throwIfAborted, sleep };
