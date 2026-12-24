# agent-manager: src/workers/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `src/workers/__init__.py` -- Marks the 'src/workers' directory as a Python package and documents that it holds worker modules for the agent-manager pipeline.
- `src/workers/gpu_session.py` -- Foundation module for tracking GPU broker sessions per worker lane, with data model, pause/resume entry points, and a worker registry.
- `src/workers/test_gpu_session.py` -- Unit tests for the GPU session module, covering session schema, pausing and resuming broker sessions, and worker session registry behavior.
<!-- wiki-index:end -->
