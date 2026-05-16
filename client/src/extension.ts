import * as path from "path";
import {
  workspace as Workspace,
  window as Window,
  ExtensionContext,
  TextDocument,
  OutputChannel,
  WorkspaceFolder,
  Uri,
  WorkspaceConfiguration,
} from "vscode";

import {
  LanguageClient,
  LanguageClientOptions,
  TransportKind,
} from "vscode-languageclient/node";

import { initializeReporter } from "./telemetry";
import TelemetryReporter from "@vscode/extension-telemetry";

const SUPPORTED_EXTENSIONS = ["css", "scss", "less"];
const SUPPORTED_EXTENSION_REGEX = /\.(css|scss|less)$/;

let reporter: TelemetryReporter = null;

let defaultClient: LanguageClient;
const clients: Map<string, LanguageClient> = new Map();

let _sortedWorkspaceFolders: string[] | undefined;
function sortedWorkspaceFolders(): string[] {
  if (_sortedWorkspaceFolders === void 0) {
    _sortedWorkspaceFolders = Workspace.workspaceFolders
      ? Workspace.workspaceFolders
          .map((folder) => {
            let result = folder.uri.toString();
            if (result.charAt(result.length - 1) !== "/") {
              result = result + "/";
            }
            return result;
          })
          .sort((a, b) => {
            return a.length - b.length;
          })
      : [];
  }
  return _sortedWorkspaceFolders;
}
Workspace.onDidChangeWorkspaceFolders(
  () => (_sortedWorkspaceFolders = undefined)
);

function getOuterMostWorkspaceFolder(folder: WorkspaceFolder): WorkspaceFolder {
  const sorted = sortedWorkspaceFolders();
  for (const element of sorted) {
    let uri = folder.uri.toString();
    if (uri.charAt(uri.length - 1) !== "/") {
      uri = uri + "/";
    }
    if (uri.startsWith(element)) {
      return Workspace.getWorkspaceFolder(Uri.parse(element))!;
    }
  }
  return folder;
}

export function activate(context: ExtensionContext): void {
  reporter = initializeReporter();
  context.subscriptions.push(reporter);

  reporter.sendTelemetryEvent("Activate Extension", { context: "client" });

  const module = context.asAbsolutePath(
    path.join("server", "out", "server.js")
  );
  const outputChannel: OutputChannel = Window.createOutputChannel("CSS Peek");

  const config: WorkspaceConfiguration = Workspace.getConfiguration("cssPeek");
  const peekFromLanguages: Array<string> = config.get(
    "peekFromLanguages"
  ) as Array<string>;
  const peekToInclude = SUPPORTED_EXTENSIONS.map((l) => `**/*.${l}`);
  const peekToExclude: Array<string> = config.get(
    "peekToExclude"
  ) as Array<string>;

  function didOpenTextDocument(document: TextDocument): void {
    try {
      if (
        !["file", "untitled"].includes(document.uri.scheme) ||
        (!peekFromLanguages.includes(document.languageId) &&
          !SUPPORTED_EXTENSION_REGEX.test(document.fileName))
      ) {
        return;
      }

      const documentSelector = [
        ...SUPPORTED_EXTENSIONS.map((language) => ({
          scheme: "file",
          language,
        })),
        ...SUPPORTED_EXTENSIONS.map((language) => ({
          scheme: "untitled",
          language,
        })),
        ...peekFromLanguages.map((language) => ({
          scheme: "file",
          language,
        })),
        ...peekFromLanguages.map((language) => ({
          scheme: "untitled",
          language,
        })),
      ];

      const uri = document.uri;
      const telemetryData = {
        context: "client",
        uriAuthority: uri.authority,
        uriFragment: uri.fragment,
        uriPath: uri.path,
        uriQuery: uri.query,
        uriScheme: uri.scheme,
        workspaceFolder: null,
      };

      // Untitled files go to a default client.
      if (uri.scheme === "untitled" && !defaultClient) {
        const debugOptions = { execArgv: ["--nolazy", "--inspect=6010"] };
        const serverOptions = {
          run: { module, transport: TransportKind.ipc },
          debug: {
            module,
            transport: TransportKind.ipc,
            options: debugOptions,
          },
        };
        const clientOptions: LanguageClientOptions = {
          documentSelector,
          synchronize: {
            configurationSection: "cssPeek",
          },
          initializationOptions: {
            stylesheets: [],
            peekFromLanguages,
          },
          diagnosticCollectionName: "css-peek",
          outputChannel,
        };
        defaultClient = new LanguageClient(
          "css-peek",
          "CSS Peek",
          serverOptions,
          clientOptions
        );
        defaultClient.registerProposedFeatures();
        defaultClient.start();
        reporter.sendTelemetryEvent("Document Opened", telemetryData);
        return;
      }
      let folder = Workspace.getWorkspaceFolder(uri);
      // Files outside a folder can't be handled. This might depend on the language.
      // Single file languages like JSON might handle files outside the workspace folders.
      if (!folder) {
        reporter.sendTelemetryEvent("Document Opened", telemetryData);
        return;
      }
      // If we have nested workspace folders we only start a server on the outer most workspace folder.
      folder = getOuterMostWorkspaceFolder(folder);
      telemetryData.workspaceFolder = folder;

      if (!clients.has(folder.uri.toString())) {
        Workspace.findFiles(
          `{${(peekToInclude || []).join(",")}}`,
          `{${(peekToExclude || []).join(",")}}`
        ).then(async (file_searches) => {
          // Read stylesheet contents on the client side using the VSCode fs
          // API so the language server doesn't need a node `fs` dependency.
          // This also makes the extension compatible with virtual workspaces
          // and the web build.
          type Stylesheet = { uri: string; languageId: string; text: string };
          const stylesheets: Stylesheet[] = (
            await Promise.all(
              file_searches.map(async (u): Promise<Stylesheet | null> => {
                try {
                  const bytes = await Workspace.fs.readFile(u);
                  return {
                    uri: u.toString(),
                    languageId: u.path.split(".").pop() || "",
                    text: Buffer.from(bytes).toString("utf8"),
                  };
                } catch (err) {
                  reporter.sendTelemetryErrorEvent("readStylesheet", {
                    context: "client",
                    method: "readStylesheet",
                    uri: u.toString(),
                    error: err instanceof Error ? err.message : String(err),
                  });
                  return null;
                }
              })
            )
          ).filter((s): s is Stylesheet => s !== null);

          const debugOptions = {
            execArgv: ["--nolazy", `--inspect=${6011 + clients.size}`],
          };
          const serverOptions = {
            run: { module, transport: TransportKind.ipc },
            debug: {
              module,
              transport: TransportKind.ipc,
              options: debugOptions,
            },
          };
          const clientOptions: LanguageClientOptions = {
            documentSelector,
            diagnosticCollectionName: "css-peek",
            synchronize: {
              configurationSection: "cssPeek",
            },
            initializationOptions: {
              stylesheets,
              peekFromLanguages,
            },
            workspaceFolder: folder,
            outputChannel,
          };
          const client = new LanguageClient(
            "css-peek",
            "CSS Peek",
            serverOptions,
            clientOptions
          );
          client.registerProposedFeatures();
          client.start();
          clients.set(folder.uri.toString(), client);
        });
      }
      reporter.sendTelemetryEvent("Document Opened", telemetryData);
    } catch (e) {
      reporter.sendTelemetryErrorEvent(e, {
        context: "client",
        method: "didOpenTextDocument",
      });
    }
  }

  Workspace.onDidOpenTextDocument(didOpenTextDocument);
  Workspace.textDocuments.forEach(didOpenTextDocument);
  Workspace.onDidChangeWorkspaceFolders((event) => {
    for (const folder of event.removed) {
      const client = clients.get(folder.uri.toString());
      if (client) {
        reporter.sendTelemetryEvent("Workspace Folder Closed", {
          context: "client",
          folderName: folder.name,
          uriAuthority: folder.uri.authority,
          uriFragment: folder.uri.fragment,
          uriPath: folder.uri.path,
          uriQuery: folder.uri.query,
          uriScheme: folder.uri.scheme,
        });

        clients.delete(folder.uri.toString());
        client.stop();
      }
    }
  });
}

export function deactivate(): Thenable<void> {
  const promises: Thenable<void>[] = [];
  if (defaultClient) {
    promises.push(defaultClient.stop());
  }
  for (const client of clients.values()) {
    promises.push(client.stop());
  }
  reporter.sendTelemetryEvent(
    "Deactivate Extension",
    { context: "client" },
    { activeClients: promises.length }
  );
  return Promise.all(promises).then(() => undefined);
}
