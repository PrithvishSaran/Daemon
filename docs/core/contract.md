# @daemon/contract

## Summary

What the kernel and its clients agree on, in one place: on-disk paths (`resolvePaths`), the wire
format (newline-delimited JSON), the mutual HMAC handshake, every RPC method's params and result
schema, and the Policy schema.

## Use this package

Change a method or the Policy here first; both the kernel (server) and `@daemon/core` (client)
pick it up and the type checker shows every place that must follow.

## Model Experience

None.

## Known limitations

- Windows named pipes only in practice; on other platforms the pipe is a Unix socket under
  `<OS_HOME>/kernel/`, which is untested.
