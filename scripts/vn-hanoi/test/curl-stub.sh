#!/usr/bin/env bash
# curl stub: prints the HTTP code from $STUB_DIR/http_code (default 200).
cat "$STUB_DIR/http_code" 2>/dev/null || echo 200
