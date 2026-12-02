# Isolated task calculations and file delivery

When local tools are enabled and the installed Docker image `hyperbot-sandbox:python3.12` is available, the platform enables the offline calculation tools by default. The [Python sandbox extension](../examples/python-sandbox-plugin.mjs) also supports explicit per-Bot grants.

- Use `sandbox_python` for calculations over explicitly attached files. Results include bounded stdout, stderr, an exit code, and the staged filenames.
- Use `sandbox_bash` for offline command-line processing over the same scoped inputs. The default image includes curl. For example, `curl --silent --show-error "file://$PWD/inputs/1-values.csv"` reads a staged file. Use `set -o pipefail` when a pipeline must report a curl error. For public URLs, use a web tool or an authorized Bot computer shell.
- Use `sandbox_python_file` to deliver one generated file after approval. The resulting file appears in the original run.

Build the default image from the repository root with `docker build -t hyperbot-sandbox:python3.12 packages/sandbox/image`. Then start the platform so it can discover the image.

The image includes Bash, curl, jq, ripgrep, file, SQLite, ZIP utilities and Poppler tools such as pdftotext. For additional tools, the Bot can pass an optional `packages` argument to any of the three sandbox tools. For example, a `sandbox_python` call can request:

```json
{"packages":{"apt":["tree"],"pip":["six==1.17.0"]},"code":"import six; print(six.__version__)"}
```

The Docker provider installs named Debian packages and PyPI wheels in a separate build before starting the offline task. Only the package names enter that build. Later calls in the same task automatically reuse its last successful package set, including after worker resume. An explicit set replaces the previous selection. A fresh task starts with the base image. Docker caches identical environments across tasks. A failed install returns `package_install_failed` with a diagnostic and skips task execution. Providers using a custom base image expose their own capabilities.

The Docker provider uses an already installed Python image with networking disabled, a read-only root filesystem, a bounded temporary working directory, and resource limits. It copies only files authorized for the current run. Inputs are available under `inputs/`, and generated files must be written under `output/`. The container is removed at completion or cancellation.

An application can register a different provider through `sandboxRunnerService`.

For official GAIA evaluation, select `examples/gaia-python-sandbox-plugin.mjs` with `HYPERBOT_GAIA_OFFICIAL_EXTENSION`. This preset adds calculation to the existing search baseline. The evaluation runner keeps the file-export tool disabled.
