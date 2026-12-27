# agent-manager: vendor/tokenfold/core/tokenfold/adapters/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `vendor/tokenfold/core/tokenfold/adapters/__init__.py` -- an empty file
- `vendor/tokenfold/core/tokenfold/adapters/ollama_native.py` -- Adapter that lets Ollama-native clients route chat and generate requests through the TokenFold proxy, encoding and decoding text while passing other Ollama API calls through unchanged.
- `vendor/tokenfold/core/tokenfold/adapters/proxy.py` -- An OpenAI-compatible reverse proxy that routes chat requests to an upstream model, applying TokenFold encoding and exposing stats, a dashboard, and a health check.
<!-- wiki-index:end -->
