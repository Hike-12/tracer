# Publish InlineTrace

## Build and install locally

Use Node.js 22.15 or newer. Check both Python 3.8 and 3.13 before packaging. Run these commands from the repository root with the Python environment you want to test activated.

```sh
npm ci
python -m pip install -r test/requirements.txt
npm run build
npm test
npm run test:api
npm run test:webview
npx @vscode/vsce@4.1.1 package
```

Set `INLINETRACE_TEST_PYTHON` to the full path of the Python executable to test a specific installation. Install the test dependencies in that same environment.

The webview test runs the bundled UI offline in a local Chrome installation. To use another Chromium build, set `INLINETRACE_BROWSER` to its executable path. The test uses synthetic values and a temporary profile.

To measure the local reader, set `INLINETRACE_BENCHMARK=1` and run `node --test --test-name-pattern="Repeated trials" tests/sample_trace.test.cjs`. The test creates a 10,000-line module and 19 helpers. It measures startup and discovery separately from 50 repeat runs, checks the results, and includes the time to send and read the JSON. VS Code rendering is separate.

To compare live capture speed between builds, run `python -B test/bench_live.py` on the same machine. It checks the response and saved trace for each request and reports the median of 25 warm requests.

Check the packaged files listed in the [release workflow](./.github/workflows/publish-marketplace.yml), including the Python readers, demo, Inspector assets, screenshots and guide. To install the package on another laptop, open the folder containing the VSIX and run the install command.

```sh
code --install-extension inlinetrace-0.6.3.vsix
code --list-extensions --show-versions
```

Look for `aliqyaan.inlinetrace@0.6.3`. You can also run **Extensions: Install from VSIX…** from the Command Palette and select the file. On a managed laptop, use your organization's approved installation process if VS Code blocks the package.

## Visual Studio Marketplace

1. Sign in to [Marketplace publisher management](https://marketplace.visualstudio.com/manage/publishers/) with your Microsoft account.
2. Open the `Aliqyaan` publisher. If you still need to register it, choose **Create publisher** and enter `Aliqyaan` as the publisher ID. The publisher ID is part of the extension's installed ID.

### Publish through GitHub Actions

1. In Marketplace publisher management, open your publisher and go to **Trusted Publishing**, then **Create**.
2. Enter a policy name. Set repository owner to `Hike-12`, repository to `tracer`, and workflow to `publish-marketplace.yml`. Leave **Environment** empty for the workflow in this repo.
3. In GitHub, open **Actions**, select **Publish to Visual Studio Marketplace**, and choose **Run workflow**. For a private repository, run it within 48 hours of creating the policy.

The manually dispatched workflow takes the version from `package.json`. It runs both test suites, checks the Inspector, Python readers, demo, guide, and Cursor files, and publishes that VSIX using Trusted Publishing. [Microsoft's Trusted Publishing setup](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#publish-with-github-actions-and-trusted-publishing)

### Publish locally with an Azure DevOps PAT

Microsoft's Azure DevOps retirement notice lists **January 27, 2027** as the shutdown date for global PATs. Use the local PAT steps while your account can still create and use one. [Azure DevOps retirement notice](https://devblogs.microsoft.com/devops/retirement-of-global-personal-access-tokens-in-azure-devops/)

1. Sign in to [Azure DevOps](https://dev.azure.com/) with the Microsoft account that manages the Marketplace publisher. [Create an Azure DevOps organization](https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/create-organization?view=azure-devops) on the free plan if you need one.
2. Open **User settings > Personal access tokens > New Token**. Name the token `InlineTrace Marketplace`, select **All accessible organizations**, and choose a short expiry.
3. Under **Custom defined**, select **Show all scopes** and enable **Marketplace > Manage**. Create the token and store it securely.
4. Run the login command below and paste the PAT at its prompt. Publish the verified package from the repository root.

```sh
npx @vscode/vsce login Aliqyaan
npx @vscode/vsce publish --packagePath inlinetrace-0.6.3.vsix
```

Check the version in publisher management after the upload. Use the publisher ID from your manifest if you changed it.

## Open VSX

1. Create an [Eclipse account](https://accounts.eclipse.org/user/register) with your GitHub username. Sign in to [Open VSX](https://open-vsx.org/) with that GitHub account.
2. In Open VSX settings, link your Eclipse account and accept the **Publisher Agreement**. Under **Access Tokens**, generate a token. Set it as `OVSX_PAT` in the environment of the terminal you will publish from.
3. Create the namespace for your first release, then publish the verified package.

```sh
npx ovsx create-namespace Aliqyaan
npx ovsx publish inlinetrace-0.6.3.vsix
```

Use the same namespace as the `publisher` field. Check the listing on Open VSX. Users can search for **InlineTrace** in Cursor or Windsurf when their extension catalog indexes it, or install the VSIX directly. [Open VSX publishing guide](https://github.com/eclipse-openvsx/openvsx/wiki/Publishing-Extensions)

Verify that the listing shows `MIT`, the license declared in `package.json`. The VSIX includes the license and notices for bundled dependencies. [Open VSX Publisher Agreement](https://open-vsx.org/publisher-agreement-v1.1)
