# Hyperbot CI Dashboard

Hyperbot hosts its CI dashboard on this repository's GitHub Pages site. The Actions workflow builds it from a pinned, MIT-licensed [Agent CI Dashboard](https://github.com/agent-CI-Infra/dashboard) revision. It reads public repository and Actions data with the build job's repository token.

1. In this repository, set **Settings → Pages → Build and deployment → Source** to **GitHub Actions**.
2. Run **Hyperbot Dashboard** from `main` for the first publish.
3. Use the deployment URL from that run, then open the **CI** tab. The **Daily** lane tracks GAIA nightly and trusted integration. The quality gate shows the aggregate score and a link to the run when GAIA nightly publishes a gate report.

The site refreshes after main-branch CI, trusted integration, and GAIA nightly runs, and hourly for Issue and PR updates. The Timeline shows CI runs grouped by lane. The E2E tab shows Chat and Task browser test results with elapsed time measured around each suite. The ST tab shows sandbox and desktop system test results. Coverage uses the LCOV report from successful unit and SDK system tests on `main`, scoped to the JavaScript files under `packages/**/dist/` included by V8.

GAIA questions, answers, logs and recordings stay in the evaluation runner. The site reads the nightly's public aggregate reports.

Edit `board-config.json` to change how Hyperbot workflows are classified. `hyperbot-dashboard.patch` adds Hyperbot's reports and Timeline to the upstream view. To update the upstream, change its pinned commit in `.github/workflows/dashboard.yml`, rebase the patch onto that revision, and check the pull request's Dashboard build before deploying.
