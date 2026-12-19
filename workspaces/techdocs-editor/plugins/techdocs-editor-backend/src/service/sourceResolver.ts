/*
 * Copyright 2025 The Backstage Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { Entity, getEntitySourceLocation } from '@backstage/catalog-model';
import { Config } from '@backstage/config';
import { InputError } from '@backstage/errors';
import { ScmIntegrationRegistry } from '@backstage/integration';
import { UrlReaderService } from '@backstage/backend-plugin-api';
import { parseReferenceAnnotation } from '@backstage/plugin-techdocs-node';
import { TECHDOCS_ANNOTATION } from '@backstage/plugin-techdocs-common';
import { ResolvedSource } from '@estehsaan/backstage-plugin-techdocs-editor-common';
import { VcsProvider } from '@estehsaan/backstage-plugin-techdocs-editor-node';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import yaml, { YAMLException } from 'js-yaml';

const GITHUB_SLUG_ANNOTATION = 'github.com/project-slug';
const GITLAB_SLUG_ANNOTATION = 'gitlab.com/project-slug';

/**
 * Validates that a `docs_dir` value parsed from mkdocs.yml or a URL hash is
 * safe to use as a path prefix when constructing file paths on the VCS provider.
 * Throws InputError if the value could allow path traversal.
 *
 * @internal
 */
function assertSafeDocsDir(docsDir: string): void {
  if (
    docsDir.startsWith('/') ||
    docsDir.startsWith('..') ||
    docsDir.includes('/../') ||
    docsDir.includes('/..') ||
    docsDir === '..' ||
    /\0/.test(docsDir)
  ) {
    throw new InputError(
      `Invalid docs_dir '${docsDir}': must be a relative path and must not escape the repository root.`,
    );
  }
  if (!/^[a-zA-Z0-9_\-./]+$/.test(docsDir)) {
    throw new InputError(
      `Invalid docs_dir '${docsDir}': only alphanumeric characters, hyphens, underscores, dots, and slashes are allowed.`,
    );
  }
}

/**
 * Validates that a candidate path does not escape the allowed root directory.
 * Throws InputError on any path traversal attempt.
 *
 * @internal
 */
function assertSafeLocalPath(candidatePath: string, allowedRoot: string): void {
  const normalizedCandidate = path.normalize(
    path.resolve(allowedRoot, candidatePath),
  );
  const normalizedRoot = path.normalize(allowedRoot);

  if (
    !normalizedCandidate.startsWith(normalizedRoot + path.sep) &&
    normalizedCandidate !== normalizedRoot
  ) {
    throw new InputError(
      `Path '${candidatePath}' resolves outside the allowed source directory. ` +
        `This may be a path traversal attempt.`,
    );
  }
}

/**
 * Attempt to derive a repo URL from the entity's SCM project-slug annotations
 * (github.com/project-slug or gitlab.com/project-slug) when techdocs-ref is
 * not a remote `url:` annotation. Returns undefined if no usable slug is found.
 */
function resolveFromSlug(
  entity: Entity,
  scmIntegrations: ScmIntegrationRegistry,
): string | undefined {
  const annotations = entity.metadata.annotations ?? {};

  const githubSlug = annotations[GITHUB_SLUG_ANNOTATION];
  if (githubSlug) {
    const githubIntegrations = scmIntegrations.github.list();
    if (githubIntegrations.length > 0) {
      const host = githubIntegrations[0].config.host;
      return `https://${host}/${githubSlug}`;
    }
  }

  const gitlabSlug = annotations[GITLAB_SLUG_ANNOTATION];
  if (gitlabSlug) {
    const gitlabIntegrations = scmIntegrations.gitlab.list();
    if (gitlabIntegrations.length > 0) {
      const host = gitlabIntegrations[0].config.host;
      return `https://${host}/${gitlabSlug}`;
    }
  }

  return undefined;
}

const SOURCE_LOCATION_ANNOTATION = 'backstage.io/source-location';
const MANAGED_BY_LOCATION_ANNOTATION = 'backstage.io/managed-by-location';

/**
 * Resolve the base path for a local `dir:` annotation.
 * Priority:
 * 1. backstage.io/source-location annotation (strip file:// prefix)
 * 2. backstage.io/managed-by-location annotation (if file:// type)
 * 3. Backstage backend working directory from config
 *
 * @internal
 */
function resolveLocalBasePath(entity: Entity, config: Config): string {
  const annotations = entity.metadata.annotations ?? {};

  // Try backstage.io/source-location first
  const sourceLocation = annotations[SOURCE_LOCATION_ANNOTATION];
  if (sourceLocation) {
    // Format: url:file:///path/to/entity or file:///path/to/entity
    let locationPath = sourceLocation;
    if (locationPath.startsWith('url:')) {
      locationPath = locationPath.slice(4);
    }
    if (locationPath.startsWith('file://')) {
      return decodeURIComponent(locationPath.slice(7));
    }
  }

  // Try backstage.io/managed-by-location
  const managedBy = annotations[MANAGED_BY_LOCATION_ANNOTATION];
  if (managedBy) {
    // Format: file:/path/to/entity/catalog-info.yaml or url:file:///path
    let locationPath = managedBy;
    if (locationPath.startsWith('url:')) {
      locationPath = locationPath.slice(4);
    }
    if (locationPath.startsWith('file://')) {
      const fullPath = decodeURIComponent(locationPath.slice(7));
      // Return directory containing the catalog file
      return path.dirname(fullPath);
    }
    if (locationPath.startsWith('file:')) {
      const fullPath = decodeURIComponent(locationPath.slice(5));
      return path.dirname(fullPath);
    }
  }

  // Fall back to Backstage working directory
  return config.getOptionalString('backend.workingDirectory') ?? process.cwd();
}

/**
 * Determine the documentation directory for a local `dir:` source.
 *
 * Resolution order:
 * 1. The `docs_dir` declared in an `mkdocs.yml` at the resolved base path.
 * 2. The conventional `docs` subdirectory, if it exists.
 * 3. The base path itself (`.`), so annotations that point directly at a docs
 *    folder (e.g. `dir:./docs`) are not double-nested into `.../docs/docs`.
 *
 * @internal
 */
async function resolveLocalDocsDir(basePath: string): Promise<string> {
  // 1. Prefer docs_dir from mkdocs.yml at the base path.
  try {
    const mkdocsContent = await fs.readFile(
      path.join(basePath, 'mkdocs.yml'),
      'utf-8',
    );
    const parsed = parseMkdocsContent(mkdocsContent);
    const docsDir = parsed.docs_dir;
    if (typeof docsDir === 'string' && docsDir.length > 0) {
      assertSafeDocsDir(docsDir);
      return docsDir;
    }
  } catch {
    // No mkdocs.yml or unreadable/invalid — fall through to convention.
  }

  // 2. Fall back to the conventional `docs/` directory if it exists.
  try {
    const stat = await fs.stat(path.join(basePath, 'docs'));
    if (stat.isDirectory()) {
      return 'docs';
    }
  } catch {
    // `docs/` does not exist — treat the base path itself as the docs dir.
  }

  // 3. Otherwise the base path already points at the docs directory.
  return '.';
}

/**
 * Parse a resolved SCM URL into a {@link ResolvedSource} with a vcs entry.
 * Handles GitHub, GitLab, and generic SCM hosts.
 *
 * @internal
 */
function resolveVcsSourceFromUrl(
  target: string,
  scmIntegrations: ScmIntegrationRegistry,
): ResolvedSource {
  const integration = scmIntegrations.byUrl(target);
  if (!integration) {
    throw new InputError(
      `No SCM integration configured for URL: ${target}. ` +
        `Add an entry in integrations.github or integrations.gitlab in app-config.yaml.`,
    );
  }

  const url = new URL(target);
  const pathParts = url.pathname.split('/').filter(Boolean);

  let repoUrl: string;
  let defaultBranch: string | undefined;
  let docsDir: string | undefined;

  if (integration.type === 'github') {
    const owner = pathParts[0];
    const repo = pathParts[1];
    if (!owner || !repo) {
      throw new InputError(
        `Cannot parse owner/repo from GitHub URL: ${target}`,
      );
    }
    repoUrl = `https://github.com/${owner}/${repo}`;
    defaultBranch = pathParts[3]; // after 'tree'
    docsDir = url.hash ? url.hash.slice(1) : undefined;
  } else if (integration.type === 'gitlab') {
    // GitLab project paths can be nested arbitrarily deep
    // (group/sub1/sub2/project). Web URLs always separate the project path
    // from the ref with `/-/`, e.g. `.../project/-/tree/main/docs` or
    // `.../project/-/blob/main/catalog-info.yaml`.
    const separatorIdx = pathParts.indexOf('-');
    const projectParts =
      separatorIdx >= 0 ? pathParts.slice(0, separatorIdx) : pathParts;
    if (projectParts.length < 2) {
      throw new InputError(
        `Cannot parse project path from GitLab URL: ${target}`,
      );
    }
    const refKind = separatorIdx >= 0 ? pathParts[separatorIdx + 1] : undefined;
    repoUrl = `${url.protocol}//${url.host}/${projectParts.join('/')}`;
    defaultBranch =
      refKind === 'tree' || refKind === 'blob'
        ? pathParts[separatorIdx + 2]
        : undefined;
    docsDir = url.hash ? url.hash.slice(1) : undefined;
  } else {
    repoUrl = `${url.protocol}//${url.host}${url.pathname
      .split('/')
      .slice(0, 3)
      .join('/')}`;
    docsDir = undefined;
    defaultBranch = undefined;
  }

  if (docsDir) {
    assertSafeDocsDir(docsDir);
  }

  return { vcs: { repoUrl, docsDir, defaultBranch } };
}

/**
 * Resolve the source location from an entity's techdocs annotation.
 * Returns additive local and/or VCS source information.
 *
 * @internal
 */
export async function resolveSource(
  entity: Entity,
  scmIntegrations: ScmIntegrationRegistry,
  _reader: UrlReaderService,
  config: Config,
): Promise<ResolvedSource> {
  let annotation: ReturnType<typeof parseReferenceAnnotation> | undefined;
  try {
    annotation = parseReferenceAnnotation(TECHDOCS_ANNOTATION, entity);
  } catch {
    // Missing annotation — try slug fallback below
  }

  // Handle dir: annotations — may be local (file://) or remote (url:)
  if (annotation && annotation.type === 'dir') {
    // Detect entity's source location type using the same approach as
    // techdocs-node's transformDirLocation / getEntitySourceLocation.
    // When an entity is loaded from GitHub (catalog provider or url: location),
    // its source-location annotation is a url: type, not file://.  In that
    // case, resolve the dir: target against the remote URL (e.g. "." →
    // repo root) and treat it as a VCS source — matching the behaviour of the
    // official TechDocs DirectoryPreparer.
    let sourceLocation: { type: string; target: string } | undefined;
    try {
      sourceLocation = getEntitySourceLocation(entity);
    } catch {
      // Entity has no source location annotation — fall through to local logic.
    }

    if (
      sourceLocation &&
      sourceLocation.type === 'url' &&
      !sourceLocation.target.startsWith('file://')
    ) {
      // Remote entity (GitHub/GitLab catalog provider): resolve dir: target
      // against the source URL (e.g. "." → repo root) and treat as VCS source,
      // matching the behaviour of the official TechDocs DirectoryPreparer.
      const resolvedUrl = scmIntegrations.resolveUrl({
        url: annotation.target,
        base: sourceLocation.target,
      });
      return resolveVcsSourceFromUrl(resolvedUrl, scmIntegrations);
    }

    // Local entity (file:// source-location or no source-location).
    const dirRelativePath = annotation.target; // e.g., ".", "./docs", "custom-docs"
    const basePath = resolveLocalBasePath(entity, config);

    // Resolve absolute path
    const absolutePath = path.resolve(basePath, dirRelativePath);

    // Security: the dir: target must stay within the entity's source-location
    // root (the folder its catalog-info.yaml was loaded from). Filesystem
    // operations are additionally sandboxed by LocalFsVcsProvider.
    assertSafeLocalPath(absolutePath, basePath);

    const local = {
      basePath: absolutePath,
      docsDir: await resolveLocalDocsDir(absolutePath),
    };

    let vcs: ResolvedSource['vcs'];
    try {
      const slugUrl = resolveFromSlug(entity, scmIntegrations);
      if (slugUrl) {
        vcs = {
          repoUrl: slugUrl,
          docsDir: undefined,
          defaultBranch: undefined,
        };
      }
    } catch {
      vcs = undefined;
    }

    return vcs ? { local, vcs } : { local };
  }

  // Handle url: annotations or missing annotations (try slug fallback)
  if (!annotation || annotation.type !== 'url') {
    const slugUrl = resolveFromSlug(entity, scmIntegrations);
    if (slugUrl) {
      return {
        vcs: {
          repoUrl: slugUrl,
          docsDir: undefined,
          defaultBranch: undefined,
        },
      };
    }
    if (!annotation) {
      throw new InputError(
        `Entity ${entity.metadata.name} is missing the '${TECHDOCS_ANNOTATION}' annotation ` +
          `and has no 'github.com/project-slug' or 'gitlab.com/project-slug' annotation to fall back to.`,
      );
    }
    throw new InputError(
      `TechDocs editor only supports 'url:' or 'dir:' type annotations. Got '${annotation.type}:'. ` +
        `Add a 'github.com/project-slug' or 'gitlab.com/project-slug' annotation, ` +
        `or change the techdocs-ref to 'url:https://github.com/org/repo' or 'dir:.'.`,
    );
  }

  return resolveVcsSourceFromUrl(annotation.target, scmIntegrations);
}

/**
 * Fetch the raw `mkdocs.yml` content for a resolved source, using the local
 * filesystem for `local` sources and the VCS provider's `readFile` for `vcs`
 * sources. Returns `undefined` when no `mkdocs.yml` exists.
 *
 * This is the single place that knows how to read `mkdocs.yml` regardless of
 * source type — every route handler (`/mkdocs`, `/tree`, `/file`,
 * `/submissions`) must go through this (and {@link resolveDocsDirFromMkdocs})
 * so the effective docs directory can never drift between endpoints or
 * between local and remote sources.
 *
 * @internal
 */
export async function fetchMkdocsContent(
  source: ResolvedSource,
  remoteProvider: VcsProvider | undefined,
  branch: string,
): Promise<string | undefined> {
  if (source.local) {
    try {
      return await fs.readFile(
        path.join(source.local.basePath, 'mkdocs.yml'),
        'utf-8',
      );
    } catch {
      return undefined;
    }
  }

  if (!remoteProvider) {
    return undefined;
  }

  try {
    const result = await remoteProvider.readFile({
      repoUrl: source.vcs!.repoUrl,
      ref: branch,
      filePath: 'mkdocs.yml',
    });
    return result.content;
  } catch (err: unknown) {
    // Only ignore a missing mkdocs.yml — rethrow network, auth, or other errors.
    if (
      !err ||
      typeof err !== 'object' ||
      (err as { name?: string }).name !== 'NotFoundError'
    ) {
      throw err;
    }
    return undefined;
  }
}

/**
 * Parse `mkdocs.yml` content into a plain object. Returns `{}` when there is
 * no content (missing file) or the content fails to parse as a mapping.
 *
 * @internal
 */
export function parseMkdocsContent(
  mkdocsContent: string | undefined,
): Record<string, unknown> {
  if (!mkdocsContent) {
    return {};
  }
  try {
    return (yaml.load(mkdocsContent) as Record<string, unknown>) ?? {};
  } catch (err) {
    // MkDocs Material configs commonly use PyYAML-specific tags such as
    // `!!python/name:material.extensions.emoji.twemoji`. js-yaml rejects any
    // unknown tag with a YAMLException, which turned the whole request into a
    // 500. The editor only reads a few plain keys (docs_dir, etc.), so retry
    // once with the tags stripped instead of failing.
    if (!(err instanceof YAMLException) || !/unknown tag/i.test(err.message)) {
      throw err;
    }
    return (
      (yaml.load(stripYamlTags(mkdocsContent)) as Record<string, unknown>) ?? {}
    );
  }
}

// Tags defined by the YAML specification that js-yaml already understands.
// Standard tags must be kept; only unknown/custom tags are removed on retry.
const RECOGNIZED_YAML_TAGS = new Set([
  'str',
  'int',
  'float',
  'bool',
  'null',
  'map',
  'seq',
  'binary',
  'timestamp',
  'omap',
  'pairs',
  'set',
  'merge',
  'value',
  'yaml',
]);

function parseYamlTagHandles(content: string): Map<string, string> {
  const handles = new Map<string, string>([
    ['!!', 'tag:yaml.org,2002:'],
    ['!', '!'],
  ]);
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  for (const rawLine of lines) {
    const line = rawLine.replace(/^\uFEFF/, '');
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }
    if (trimmed.startsWith('%TAG')) {
      const match = line.match(
        /^%TAG[ \t]+(\S+)[ \t]+(\S+)(?:[ \t]+#.*)?[ \t]*$/,
      );
      if (match) {
        handles.set(match[1], match[2]);
      }
      continue;
    }
    if (trimmed.startsWith('%')) {
      continue;
    }
    break;
  }
  return handles;
}

function decodeYamlTagUri(uri: string): string {
  try {
    return decodeURIComponent(uri);
  } catch {
    return uri.replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
  }
}

function expandYamlTag(
  tag: string,
  tagHandles: Map<string, string>,
): string | null {
  if (tag.startsWith('!<') && tag.endsWith('>')) {
    return decodeYamlTagUri(tag.slice(2, -1));
  }
  if (!tag.startsWith('!') || tag === '!') {
    return null;
  }
  let handle = '!';
  let suffix = tag.slice(1);
  if (tag.startsWith('!!')) {
    handle = '!!';
    suffix = tag.slice(2);
  } else {
    const nextBang = tag.indexOf('!', 1);
    if (nextBang !== -1) {
      handle = tag.slice(0, nextBang + 1);
      suffix = tag.slice(nextBang + 1);
    }
  }
  const prefix = tagHandles.get(handle);
  return prefix === undefined
    ? null
    : decodeYamlTagUri(prefix) + decodeYamlTagUri(suffix);
}

function isRecognizedYamlTag(
  tag: string,
  tagHandles: Map<string, string>,
): boolean {
  const uri = expandYamlTag(tag, tagHandles);
  if (uri === null) {
    return false;
  }
  const prefix = 'tag:yaml.org,2002:';
  return (
    uri.startsWith(prefix) && RECOGNIZED_YAML_TAGS.has(uri.slice(prefix.length))
  );
}

/**
 * Remove unknown/custom YAML tag tokens (e.g. `!!python/name:...`,
 * `!<tag:yaml.org,2002:python/name:...>`, `!custom`) while keeping recognized
 * standard tags (such as `!!str`) and the rest of the document intact.
 *
 * @internal
 */
function stripYamlTags(content: string): string {
  const tagHandles = parseYamlTagHandles(content);
  // Normalize CRLF so carriage returns are not scanned as YAML tokens.
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const output: string[] = [];
  let quote: '"' | "'" | null = null;
  let blockParentIndent: number | null = null;
  let blockPlainParentIndent: number | null = null;
  let pendingMappingValueIndent: number | null = null;
  let pendingTagParentIndent: number | null = null;
  let pendingTagOutputIndex: number | null = null;
  let expectNode = true;
  let lastNodeQuoted = false;
  let removedTagOnly = false;
  const flowStack: string[] = [];

  const pendingNullMarker = '\u0000yaml-pending-null\u0000';
  const insertPendingNull = (index: number) => {
    const previous = output[index];
    if (previous.includes(pendingNullMarker)) {
      output[index] = previous.replace(pendingNullMarker, 'null ');
      return;
    }
    output[index] = previous.endsWith('\n')
      ? `${previous.slice(0, -1)}null\n`
      : `${previous}null`;
  };
  const dropPendingNull = (index: number) => {
    output[index] = output[index].replace(pendingNullMarker, '');
  };

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const newline = lineIndex < lines.length - 1 ? '\n' : '';
    const indentMatch = line.match(/^[ \t]*/)?.[0] ?? '';
    const lineIndent = indentMatch.length;
    const sequencePrefix = line.slice(lineIndent).match(/^(?:-[ \t]+)+/)?.[0];
    const entryIndent = lineIndent + (sequencePrefix?.length ?? 0);

    if (pendingTagOutputIndex !== null && pendingTagParentIndent !== null) {
      if (line.trim() === '' || line.trimStart().startsWith('#')) {
        output.push(line + newline);
        continue;
      }
      const indentlessSequence =
        lineIndent === pendingTagParentIndent &&
        /^-(?:[ \t]|$)/.test(line.slice(lineIndent));
      // A flow collection can start on the next line at the same indentation
      // as the tag; it is still the tagged value, not a missing/null value.
      const flowCollection =
        lineIndent === pendingTagParentIndent &&
        /^[\[{]/.test(line.slice(lineIndent));
      if (
        lineIndent > pendingTagParentIndent ||
        indentlessSequence ||
        flowCollection
      ) {
        dropPendingNull(pendingTagOutputIndex);
        removedTagOnly = false;
      } else {
        insertPendingNull(pendingTagOutputIndex);
        removedTagOnly = false;
      }
      pendingTagParentIndent = null;
      pendingTagOutputIndex = null;
      pendingMappingValueIndent = null;
    }

    if (blockParentIndent !== null) {
      if (line.trim() === '') {
        output.push(line + newline);
        continue;
      }
      if (lineIndent > blockParentIndent) {
        output.push(line + newline);
        continue;
      }
      blockParentIndent = null;
    }

    if (blockPlainParentIndent !== null) {
      if (line.trim() === '') {
        output.push(line + newline);
        continue;
      }
      if (lineIndent > blockPlainParentIndent) {
        output.push(line + newline);
        continue;
      }
      blockPlainParentIndent = null;
    }

    let result = '';
    let i = 0;
    let afterMappingColon = false;
    if (!quote) {
      result += indentMatch;
      i = indentMatch.length;
      // Flow plain scalars can continue across lines; only reset node
      // expectation at the start of a new line outside a flow scalar.
      if (flowStack.length === 0 || expectNode) {
        expectNode = true;
      }
      if (/^---(?=\s|$)/.test(line.slice(i))) {
        result += '---';
        i += 3;
        expectNode = true;
      }
    }

    while (i < line.length) {
      const ch = line[i];

      if (!quote && ch !== ':' && ch !== ' ' && ch !== '\t') {
        lastNodeQuoted = false;
      }

      if (quote === '"') {
        if (ch === '\\' && i + 1 < line.length) {
          result += line.slice(i, i + 2);
          i += 2;
          continue;
        }
        result += ch;
        i++;
        if (ch === '"') {
          quote = null;
          expectNode = false;
          lastNodeQuoted = true;
        }
        continue;
      }
      if (quote === "'") {
        result += ch;
        i++;
        if (ch === "'") {
          if (line[i] === "'") {
            result += line[i];
            i++;
          } else {
            quote = null;
            expectNode = false;
            lastNodeQuoted = true;
          }
        }
        continue;
      }

      // A comment starts at `#` after whitespace (or at the line start).
      if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
        if (removedTagOnly) {
          if (pendingTagOutputIndex === null) {
            pendingTagParentIndent =
              pendingMappingValueIndent ??
              (afterMappingColon ? entryIndent : lineIndent);
            pendingTagOutputIndex = output.length;
            result += pendingNullMarker;
          } else {
            result += 'null';
          }
          removedTagOnly = false;
        }
        result += line.slice(i);
        break;
      }

      if (ch === '"' || ch === "'") {
        if (expectNode) {
          removedTagOnly = false;
          quote = ch;
          lastNodeQuoted = false;
          result += ch;
          i++;
          continue;
        }
        result += ch;
        i++;
        continue;
      }

      if (expectNode) {
        if (ch === ' ' || ch === '\t') {
          result += ch;
          i++;
          continue;
        }
        if (ch === '!') {
          const tag = readYamlTag(line, i);
          if (tag === '!' || isRecognizedYamlTag(tag, tagHandles)) {
            result += tag;
          } else {
            removedTagOnly = true;
            if (line.slice(i + tag.length).trim() === '') {
              pendingTagParentIndent =
                pendingMappingValueIndent ??
                (afterMappingColon ? entryIndent : lineIndent);
              pendingTagOutputIndex = output.length;
            }
          }
          i += tag.length;
          expectNode = true;
          continue;
        }
        if (ch === '&') {
          let j = i + 1;
          while (j < line.length && !/[\s,[\]{}]/.test(line[j])) j++;
          removedTagOnly = false;
          result += line.slice(i, j);
          i = j;
          expectNode = true;
          continue;
        }
        if (ch === '*') {
          let j = i + 1;
          while (j < line.length && !/[\s,[\]{}]/.test(line[j])) j++;
          removedTagOnly = false;
          result += line.slice(i, j);
          i = j;
          expectNode = false;
          continue;
        }
        if (ch === '[' || ch === '{') {
          removedTagOnly = false;
          flowStack.push(ch);
          result += ch;
          i++;
          expectNode = true;
          continue;
        }
        if (ch === ']' || ch === '}') {
          if (removedTagOnly) {
            result += 'null';
            removedTagOnly = false;
          }
          if (flowStack.length > 0) {
            flowStack.pop();
          }
          result += ch;
          i++;
          expectNode = false;
          continue;
        }
        if (ch === ',' && flowStack.length > 0) {
          if (removedTagOnly) {
            result += 'null';
            removedTagOnly = false;
          }
          result += ch;
          i++;
          expectNode = true;
          continue;
        }
        if (
          (ch === '-' || ch === '?') &&
          (i + 1 >= line.length || /\s/.test(line[i + 1]))
        ) {
          result += ch;
          i++;
          expectNode = true;
          continue;
        }
        if (ch === ':') {
          result += ch;
          i++;
          lastNodeQuoted = false;
          if (
            i >= line.length ||
            /\s/.test(line[i]) ||
            '[]{},'.includes(line[i])
          ) {
            expectNode = true;
          }
          continue;
        }
        if (ch === '|' || ch === '>') {
          const rest = line.slice(i);
          if (/^[|>][+-]?[1-9]?[+-]?(?:[ \t]+#.*)?[ \t]*$/.test(rest)) {
            removedTagOnly = false;
            result += rest;
            blockParentIndent = afterMappingColon
              ? (pendingMappingValueIndent ?? entryIndent)
              : lineIndent;
            i = line.length;
            break;
          }
        }
        // A plain scalar starts here; any later `!`, `[`, or `]` belongs to
        // the scalar until its block context ends. In a compact sequence
        // mapping (`- key: value`), sibling keys align with the entry indent
        // (after the `- `), not with the dash indentation.
        removedTagOnly = false;
        if (flowStack.length === 0) {
          if (afterMappingColon) {
            blockPlainParentIndent = sequencePrefix
              ? entryIndent
              : (pendingMappingValueIndent ?? entryIndent);
          } else {
            blockPlainParentIndent = lineIndent;
          }
        }
        pendingMappingValueIndent = null;
        expectNode = false;
        result += ch;
        i++;
        continue;
      }

      if (ch === ':') {
        const next = line[i + 1];
        if (
          next === undefined ||
          /\s/.test(next) ||
          next === ',' ||
          next === ']' ||
          next === '}' ||
          (flowStack.length > 0 && lastNodeQuoted) ||
          (flowStack.length > 0 && (next === '[' || next === '{'))
        ) {
          result += ch;
          i++;
          lastNodeQuoted = false;
          expectNode = true;
          blockPlainParentIndent = null;
          if (flowStack.length === 0) {
            pendingMappingValueIndent = entryIndent;
          }
          afterMappingColon = true;
          continue;
        }
        result += ch;
        i++;
        lastNodeQuoted = false;
        continue;
      }
      if (ch === '[' || ch === '{') {
        result += ch;
        i++;
        continue;
      }
      if (ch === ']' || ch === '}') {
        if (flowStack.length > 0) {
          flowStack.pop();
        }
        result += ch;
        i++;
        expectNode = false;
        continue;
      }
      if (ch === ',' && flowStack.length > 0) {
        result += ch;
        i++;
        expectNode = true;
        continue;
      }
      result += ch;
      i++;
    }
    if (removedTagOnly && pendingTagOutputIndex === null) {
      result += 'null';
      removedTagOnly = false;
    }
    output.push(result + newline);
  }
  if (pendingTagOutputIndex !== null) {
    insertPendingNull(pendingTagOutputIndex);
  }
  return output.join('');
}

function readYamlTag(line: string, start: number): string {
  if (line.startsWith('!<', start)) {
    const end = line.indexOf('>', start + 2);
    return end === -1 ? line.slice(start) : line.slice(start, end + 1);
  }
  let end = start + 1;
  if (line[end] === '!') end++;
  // A shorthand tag suffix may include URI characters such as `#`; only
  // whitespace and flow indicators end the token.
  while (end < line.length && !/[\s,[\]{}]/.test(line[end])) end++;
  return line.slice(start, end);
}

/**
 * Resolve the effective docs directory from parsed `mkdocs.yml` content,
 * falling back to `fallback` (the source's pre-resolved `docsDir`) when
 * `mkdocs.yml` has no `docs_dir` key. Validates any `docs_dir` override via
 * {@link assertSafeDocsDir} before it is used to build file paths.
 *
 * @internal
 */
export function resolveDocsDirFromMkdocs(
  parsedMkdocs: Record<string, unknown>,
  fallback: string,
): string {
  const docsDir = parsedMkdocs.docs_dir;
  if (typeof docsDir === 'string' && docsDir.length > 0) {
    assertSafeDocsDir(docsDir);
    return docsDir;
  }
  return fallback;
}
