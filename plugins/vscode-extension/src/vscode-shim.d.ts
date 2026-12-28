/**
 * Minimal typed ambient declarations for the VS Code Extension API subset used by
 * MarshAI's thin side-pane wrapper (keeps root package dependencies strictly zero-bloat).
 */
declare module "vscode" {
  export interface Disposable {
    dispose(): unknown;
  }
  export interface Uri {
    readonly fsPath: string;
    toString(): string;
  }
  export namespace Uri {
    export function file(path: string): Uri;
    export function parse(value: string): Uri;
  }
  export class Range {
    readonly start: { readonly line: number; readonly character: number };
    readonly end: { readonly line: number; readonly character: number };
    constructor(
      startLine: number,
      startCharacter: number,
      endLine: number,
      endCharacter: number
    );
  }
  export interface WorkspaceFolder {
    readonly uri: Uri;
    readonly name: string;
  }
  export interface WorkspaceConfiguration {
    get<T>(section: string, defaultValue: T): T;
    inspect<T>(section: string):
      | {
          defaultValue?: T;
          globalValue?: T;
          workspaceValue?: T;
          workspaceFolderValue?: T;
        }
      | undefined;
  }
  export interface TextDocument {
    readonly uri: Uri;
  }
  export namespace workspace {
    export const isTrusted: boolean;
    export const workspaceFolders: readonly WorkspaceFolder[] | undefined;
    export function getConfiguration(section?: string): WorkspaceConfiguration;
    export function openTextDocument(uri: Uri): PromiseLike<TextDocument>;
  }
  export interface Webview {
    options: {
      enableScripts?: boolean;
      localResourceRoots?: readonly Uri[];
    };
    html: string;
    readonly cspSource: string;
    onDidReceiveMessage(
      listener: (message: unknown) => unknown,
      thisArgs?: unknown,
      disposables?: Disposable[]
    ): Disposable;
    postMessage(message: unknown): PromiseLike<boolean>;
  }
  export interface WebviewView {
    readonly webview: Webview;
    show?(preserveFocus?: boolean): void;
    onDidDispose(
      listener: () => unknown,
      thisArgs?: unknown,
      disposables?: Disposable[]
    ): Disposable;
  }
  export interface WebviewViewProvider {
    resolveWebviewView(webviewView: WebviewView): void | PromiseLike<void>;
  }
  export namespace window {
    export function registerWebviewViewProvider(
      viewId: string,
      provider: WebviewViewProvider,
      options?: { webviewOptions?: { retainContextWhenHidden?: boolean } }
    ): Disposable;
    export function showTextDocument(
      document: TextDocument,
      options?: { preview?: boolean; selection?: Range }
    ): PromiseLike<unknown>;
    export function showErrorMessage(message: string): PromiseLike<string | undefined>;
  }
  export namespace commands {
    export function registerCommand(
      command: string,
      callback: (...args: unknown[]) => unknown
    ): Disposable;
    export function executeCommand<T = unknown>(command: string, ...rest: unknown[]): PromiseLike<T>;
  }
  export namespace env {
    export const appName: string;
    export function openExternal(target: Uri): PromiseLike<boolean>;
  }
  export interface ExtensionContext {
    readonly subscriptions: Disposable[];
  }
}
