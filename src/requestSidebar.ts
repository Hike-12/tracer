import * as vscode from "vscode";
import { LiveRequests, runLabel, RunSummary, runStatus } from "./liveRequests";

function runItem(run: RunSummary): vscode.TreeItem {
  const item = new vscode.TreeItem(runLabel(run));
  const time = new Date(run.receivedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  item.id = run.id;
  item.description = (run.status ?? runStatus(run)) + " · " + time;
  const source = "label" in run && run.kind === "sample" ? "Local sample" : undefined;
  item.tooltip = [source, runLabel(run), item.description, new Date(run.receivedAt).toLocaleDateString()].filter(Boolean).join("\n");
  item.contextValue = "inlinetrace.request";
  const icon = "label" in run ? run.kind === "sample" ? "json" : run.kind === "test" ? "beaker" : "file-code"
    : "arrow-right";
  item.iconPath = new vscode.ThemeIcon(icon);
  item.command = { command: "inlinetrace.inspectRequest", title: "Open run", arguments: [run.id] };
  return item;
}

export class RequestSidebar implements vscode.TreeDataProvider<vscode.TreeItem>, vscode.Disposable {
  private readonly updates = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.updates.event;

  constructor(private readonly live: LiveRequests) {}

  getTreeItem(item: vscode.TreeItem): vscode.TreeItem {
    return item;
  }

  getChildren(item?: vscode.TreeItem): vscode.TreeItem[] {
    if (item) return [];
    const { history, error } = this.live.view;
    const rows = history.map(runItem);
    if (error) {
      const warning = new vscode.TreeItem(error);
      warning.tooltip = error;
      warning.iconPath = new vscode.ThemeIcon("warning");
      rows.unshift(warning);
    }
    return rows;
  }

  refresh(): void { this.updates.fire(); }
  dispose(): void { this.updates.dispose(); }
}
