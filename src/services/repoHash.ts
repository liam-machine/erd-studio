/**
 * Which repository a diagram is in, as a hash: how usage telemetry can count
 * the installs that work in the same repository without ever being told its
 * name. The remote's address is read from the repository's own git config on
 * the device, cut down to `owner/name`, and hashed here; only the hash goes
 * any further (`telemetry.diagramUsed`).
 *
 * `owner/name` rather than the bare name, because "analytics" or "dbt" is a
 * repository at many companies and would count strangers as one team. The host
 * is left out, so an SSH alias (`git@github-work:acme/dbt.git`) and the HTTPS
 * address of one repository give one hash.
 *
 * A hash is not a secret: someone who holds it can confirm a name they have
 * already guessed. `telemetry.json` says so.
 *
 * Pure Node, no `vscode`; never runs git.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { findGitDirs } from './outsideChange';

/** Our own repositories: many people clone the samples, and they are not a team. */
const OWN_REPOS: ReadonlySet<string> = new Set([
  'liam-machine/erd-studio',
  'liam-machine/erd-studio-sample',
  'erd-studio/erd-studio-demo',
]);

const MAX_CONFIG_BYTES = 1024 * 1024;

/**
 * `owner/name`, lower-cased, of a git remote's address, or `undefined` for one
 * that names no hosted repository (a folder, a `file:` address). Credentials,
 * host, port and `.git` are dropped. A nested group keeps every level
 * (`acme/data/dbt`), and Azure DevOps' HTTPS and SSH forms both give
 * `organisation/project/name`.
 */
export function repoNameOf(remote: string): string | undefined {
  const url = remote.trim();
  let host: string;
  let rest: string;
  const full = /^(?:https?|ssh|git|git\+ssh):\/\/(?:[^/]*@)?([^/:]+)(?::\d*)?\/(.*)$/i.exec(url);
  if (full) {
    [, host, rest] = full;
  } else {
    // scp-like `[user@]host:path`. One letter before the colon is a Windows drive.
    const scp = /^(?:[^/\\@:]+@)?([^/\\@:]{2,}):(?!\/\/)(.*)$/.exec(url);
    if (!scp) return undefined;
    [, host, rest] = scp;
  }
  try {
    rest = decodeURIComponent(rest);
  } catch {
    // A stray % is part of the name.
  }
  let parts = rest.replace(/[?#].*$/, '').toLowerCase().split('/').filter(Boolean);
  host = host.toLowerCase();

  const git = parts.indexOf('_git');
  if (git >= 0) {
    // Azure DevOps over HTTPS: [org/][collection/][project/]_git/name.
    const name = parts[git + 1];
    let before = parts.slice(0, git).filter((p) => p !== 'defaultcollection');
    const org = /^([^.]+)\.visualstudio\.com$/.exec(host)?.[1];
    if (org) before = [org, ...before];
    if (!name || before.length === 0) return undefined;
    // A project's default repository may leave the project out: it has the same name.
    parts = before.length === 1 ? [before[0], name, name] : [...before, name];
  } else if (parts[0] === 'v3' && parts.length === 4) {
    // Azure DevOps over SSH: v3/org/project/name.
    parts = parts.slice(1);
  } else if (parts[0] === 'scm' && parts.length === 3) {
    // Bitbucket Server over HTTPS: scm/project/name; its SSH address has no scm.
    parts = parts.slice(1);
  }
  if (parts.length < 2) return undefined;
  parts[parts.length - 1] = parts[parts.length - 1].replace(/\.git$/, '');
  if (parts.includes('') || parts.includes('.') || parts.includes('..')) return undefined;
  return parts.join('/');
}

/** The address of `origin` in a git config's text, else of its only remote. */
export function remoteOf(config: string): string | undefined {
  const urls = new Map<string, string>();
  let remote: string | undefined;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      remote = /^\[\s*remote\s+"((?:[^"\\]|\\.)*)"\s*\]/i.exec(line)?.[1];
      continue;
    }
    if (remote === undefined || urls.has(remote)) continue;
    const value = /^url\s*=\s*(?:"([^"]*)"|([^\s#;"]+))/i.exec(line);
    if (value) urls.set(remote, value[1] ?? value[2]);
  }
  return urls.get('origin') ?? (urls.size === 1 ? [...urls.values()][0] : undefined);
}

/** The hash of `owner/name` as sent: the first 16 hex digits of a SHA-256. */
export function hashRepoName(name: string): string {
  return createHash('sha256').update(`erd-studio/repo/1:${name}`).digest('hex').slice(0, 16);
}

/**
 * The hash of the repository holding `file`, or `undefined`: no repository, no
 * remote, one that names no hosted repository, or one of our own. Never throws.
 */
export function repoHashOf(file: string): string | undefined {
  try {
    const found = findGitDirs(path.dirname(file));
    if (found === 'none' || found === 'unreadable') return undefined;
    const config = path.join(found.commonDir, 'config');
    if (fs.statSync(config).size > MAX_CONFIG_BYTES) return undefined;
    const remote = remoteOf(fs.readFileSync(config, 'utf8'));
    const name = remote === undefined ? undefined : repoNameOf(remote);
    return name === undefined || OWN_REPOS.has(name) ? undefined : hashRepoName(name);
  } catch {
    return undefined;
  }
}
