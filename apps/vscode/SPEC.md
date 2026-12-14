# inventarch-ia

Public language mechanism. The [language reference](LANGUAGE.md) defines vocabulary and evaluation limits. Package exports describe the installed API. Curated agent methods and hosted services are [supplied independently](../../docs/reference/hosted-service/README.md).

Restricted Mode (2026-12-14): the manifest declares untrusted workspaces `limited`. While `vscode.workspace.isTrusted` is false the extension starts no language server, for the folders open at activation and for folders added later, so nothing in the workspace is listed, read or analyzed and only the grammar and language configuration apply. When trust is granted (`onDidGrantWorkspaceTrust`) it starts one server per local `file:` folder, as it does at once in a trusted workspace. `tests/extension.test.ts` pins both, with `vscode` and the language client stood in.
