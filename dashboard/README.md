# Hyperbot CI Dashboard

Hyperbot hosts its CI dashboard on this repository's GitHub Pages site. The Actions workflow builds it from a pinned, MIT-licensed [Agent CI Dashboard](https://github.com/agent-CI-Infra/dashboard) revision. It reads public repository and Actions data with the build job's repository token.

1. In this repository, set **Settings → Pages → Build and deployment → Source** to **GitHub Actions**.
2. Run **Hyperbot Dashboard** from `main` for the first publish.
3. Use the deployment URL from that run, then open the **CI** tab. The **Daily** lane tracks **Hyperbot GAIA nightly**. The quality gate shows the aggregate score and a link to the run when the nightly publishes a gate report.

The site refreshes after each GAIA nightly on `main`, including failures. GAIA questions, answers, logs and recordings stay in the evaluation runner; the site reads only the aggregate reports published by the nightly.

Edit `board-config.json` to change how Hyperbot workflows are classified. `gaia-results.patch` adds aggregate case counts to the upstream single-repository view. To update the upstream, change its pinned commit in `.github/workflows/dashboard.yml`, rebase the patch onto that revision, and check the pull request's Dashboard build before deploying.
