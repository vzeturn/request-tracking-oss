// The only parts of @sentry/react the app uses (RT-0679). Loaded as a lazy chunk by ./sentry.ts; naming them here lets the
// bundler drop the rest of the SDK (replay, feedback, tracing), which a dynamic import of the whole package would keep.
export { captureReactException, init } from '@sentry/react';
