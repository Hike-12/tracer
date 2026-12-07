import * as vscode from "vscode";
import type { LiveRequests, RequestSummary } from "./liveRequests";

function action(label: string, command: string, icon: string): vscode.TreeItem {
  const item = new vscode.TreeItem(label);
  item.iconPath = new vscode.ThemeIcon(icon);
  item.command = { command, title: label };
  return item;
}

function requestItem(request: RequestSummary): vscode.TreeItem {
  const label = `${request.method} ${request.path}`;
  const status = request.status ? String(request.status) : "No response";
  const duration = `${request.durationMs.toFixed(1)} ms`;
  const item = new vscode.TreeItem(label);
  item.id = request.id;
  item.description = `${status} · ${duration}`;
  item.tooltip = [label, item.description, new Date(request.receivedAt).toLocaleString()].join("\n");
  item.contextValue = "inlinetrace.request";
  item.iconPath = request.status >= 400
    ? new vscode.ThemeIcon("error", new vscode.ThemeColor("errorForeground")) : new vscode.ThemeIcon("arrow-right");
  item.command = { command: "inlinetrace.inspectRequest", title: "Inspect request", arguments: [request.id] };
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
    const { state, mode, history, error } = this.live.view;
    const capture = state === "starting" ? new vscode.TreeItem("Starting capture…")
      : action(state === "on" ? "Pause capture" : state === "off" ? "Resume capture" : "Start capture",
        "inlinetrace.toggleLive", state === "on" ? "debug-pause" : "play");
    capture.id = "capture";
    const rows = [capture];
    if (state === "stopped" || mode === "terminal") {
      rows.push(action(mode === "terminal" ? "Show tracing terminal" : "Open tracing terminal",
        "inlinetrace.openTracingTerminal", "terminal"));
    }
    if (error && state === "stopped") {
      rows.push(action("Change server command", "inlinetrace.changeServerCommand", "edit"));
    }
    if (error || !history.length) {
      const message = error ?? (state !== "on" ? "No requests yet" : mode === "terminal"
        ? "Start the server, then send a request" : "Send a request from Postman");
      const hint = new vscode.TreeItem(message);
      hint.tooltip = message;
      if (error) hint.iconPath = new vscode.ThemeIcon("warning");
      rows.push(hint);
    }
    rows.push(...history.map(requestItem));
    return rows;
  }

  refresh(): void {
    this.updates.fire();
  }

  dispose(): void {
    this.updates.dispose();
  }
}
