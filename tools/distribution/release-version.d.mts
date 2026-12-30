import type { PublicPackage } from './npm-release.mjs';
import type { Bump } from './release-notes.mjs';
export interface VersionResult {
  action: 'none' | 'version' | 'amend' | 'refresh';
  state: 'published' | 'prepared';
  version: string;
  previous?: string;
  bump?: Bump;
  baseline?: { commit: string; version: string };
  notes?: string[];
  changeset?: string;
  sha256?: string;
  files?: number;
  nativeRegenerationRequired?: boolean;
  nativeLedgerCarried?: boolean;
  pending?: number;
  reason?: string;
}
export declare const EDITOR_MANIFEST: string;
export declare const EDITOR_NOTICES: string;
export declare const NATIVE_LEDGER: string;
export declare const NATIVE_NOTES: string;
export declare function versionRelease(
  root: string,
  projects: PublicPackage[],
  options?: {
    write?: boolean;
    registry?: ((name: string, version: string) => Promise<boolean>) | null;
    sealInputs?: boolean;
    refresh?: boolean;
    publishedOnly?: boolean;
    /** Whether a tagged version also has its GitHub release; with publishedOnly, one without it is unfinished. */
    released?: ((version: string) => Promise<boolean>) | null;
  },
): Promise<VersionResult>;
export declare function releaseCanPublish(root: string): boolean;
export declare function pullRequestBody(root: string, result: VersionResult): string;
