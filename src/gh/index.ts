// The gh domain (docs/architecture.md): what other domains import from it.
export { createGh, GhError, ghFailure, type Gh } from './gh.ts';
export { checkRepo, requestsRepo, type Issue, type IssueComment, type LabelSpec, type Permission, type RepoInfo, type RequestsRepo } from './issues.ts';
export {
  ARTIFACTS_TAG, CONTEXT_TAG, releases, type Asset, type IssueSummary, type Releases, type RepoComment,
} from './releases.ts';
