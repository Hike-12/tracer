# Publish InlineTrace

## Build and install locally

Use Node.js 22.15 or newer and run these commands from the repository root.

```sh
npm ci
npm run build
npx @vscode/vsce package
```

The package is `inlinetrace-0.1.0.vsix`. Share it with the people who should install it. On the other laptop, open the folder that contains the package and run the install command.

```sh
code --install-extension inlinetrace-0.1.0.vsix
code --list-extensions --show-versions
```

Look for `hike-12.inlinetrace@0.1.0`. You can also run **Extensions: Install from VSIX...** from the Command Palette and select the file. On a managed laptop, use your organization's approved installation process if VS Code blocks the package.

## Visual Studio Marketplace

1. Sign in to [Marketplace publisher management](https://marketplace.visualstudio.com/manage/publishers/) with your Microsoft account.
2. Choose **Create publisher**. Set the display name you want and use `Hike-12` as the publisher ID if it is available to your account. If you use a different ID, update `publisher` in `package.json` and rebuild. The publisher ID is part of the extension's installed ID.

### Publish through GitHub Actions

1. In Marketplace publisher management, open your publisher and go to **Trusted Publishing**, then **Create**.
2. Enter a policy name. Set repository owner to `Hike-12`, repository to `tracer`, and workflow to `publish-marketplace.yml`. Leave **Environment** empty for the workflow in this repo.
3. In GitHub, open **Actions**, select **Publish to Visual Studio Marketplace**, and choose **Run workflow**. For a private repository, run it within 48 hours of creating the policy.

The workflow runs `npx @vscode/vsce@4.1.1 publish --oidc`. It only runs when dispatched manually. [Microsoft's Trusted Publishing setup](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#publish-with-github-actions-and-trusted-publishing)

### Publish locally with an Azure DevOps PAT

Microsoft's Azure DevOps retirement notice lists **January 27, 2027** as the shutdown date for global PATs. Use the local PAT steps while your account can still create and use one. [Azure DevOps retirement notice](https://devblogs.microsoft.com/devops/retirement-of-global-personal-access-tokens-in-azure-devops/)

1. Sign in to [Azure DevOps](https://dev.azure.com/) with the Microsoft account that manages the Marketplace publisher. [Create an Azure DevOps organization](https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/create-organization?view=azure-devops) on the free plan if you need one.
2. Open **User settings > Personal access tokens > New Token**. Name the token `InlineTrace Marketplace`, select **All accessible organizations**, and choose a short expiry.
3. Under **Custom defined**, select **Show all scopes** and enable **Marketplace > Manage**. Create the token and store it securely.
4. Run the login command below and paste the PAT at its prompt. Publish the verified package from the repository root.

```sh
npx @vscode/vsce login Hike-12
npx @vscode/vsce publish --packagePath inlinetrace-0.1.0.vsix
```

Check the version in publisher management after the upload. Use the publisher ID from your manifest if you changed it.

## Open VSX

1. Create an [Eclipse account](https://accounts.eclipse.org/user/register) with your GitHub username. Sign in to [Open VSX](https://open-vsx.org/) with that GitHub account.
2. In Open VSX settings, link your Eclipse account and accept the **Publisher Agreement**. Under **Access Tokens**, generate a token. Set it as `OVSX_PAT` in the environment of the terminal you will publish from.
3. Create the namespace for your first release, then publish the verified package.

```sh
npx ovsx create-namespace Hike-12
npx ovsx publish inlinetrace-0.1.0.vsix
```

Use the same namespace as the `publisher` field. Check the listing on Open VSX. Users can search for **InlineTrace** in Cursor or Windsurf when their extension catalog indexes it, or install the VSIX directly. [Open VSX publishing guide](https://github.com/eclipse-openvsx/openvsx/wiki/Publishing-Extensions)

The included license permits installation and use of copies received with the owner's permission. Before publishing publicly, confirm that the listing shows the intended license and that you can authorize distribution through the registry. [Open VSX Publisher Agreement](https://open-vsx.org/publisher-agreement-v1.1)
