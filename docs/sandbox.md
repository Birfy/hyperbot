# Isolated task calculations and file delivery

When local tools are enabled and the installed Docker image `python:3.12-slim-bookworm` is available, the platform enables the offline calculation tools by default. The [Python sandbox extension](../examples/python-sandbox-plugin.mjs) also supports explicit per-Bot grants.

- Use `sandbox_python` for calculations over explicitly attached files. Results include bounded stdout, stderr, an exit code, and the staged filenames.
- Use `sandbox_bash` for offline command-line processing over the same scoped inputs.
- Use `sandbox_python_file` to deliver one generated file after approval. The resulting file appears in the original run.

The Docker provider uses an already installed Python image with networking disabled, a read-only root filesystem, a bounded temporary working directory, and resource limits. It copies only files authorized for the current run. Inputs are available under `inputs/`, and generated files must be written under `output/`. The container is removed at completion or cancellation.

An application can register a different provider through `sandboxRunnerService`.

For official GAIA evaluation, select `examples/gaia-python-sandbox-plugin.mjs` with `HYPERBOT_GAIA_OFFICIAL_EXTENSION`. This preset adds calculation to the existing search baseline. The evaluation runner keeps the file-export tool disabled.
