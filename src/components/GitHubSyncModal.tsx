import React, { useEffect, useState } from 'react';
import {
  X,
  GitBranch,
  Upload,
  CheckCircle2,
  Copy,
  Check,
  Loader2,
  Terminal,
  ExternalLink,
  Download,
} from 'lucide-react';

interface GitHubSyncModalProps {
  isOpen: boolean;
  onClose: () => void;
}

interface GitStatusInfo {
  branch: string;
  latestCommit: string;
  remoteUrl: string;
  trackedFileCount: number;
  trackedFiles: string[];
}

export const GitHubSyncModal: React.FC<GitHubSyncModalProps> = ({
  isOpen,
  onClose,
}) => {
  const [repoUrl, setRepoUrl] = useState(
    'https://github.com/thetkomaung9/myanmarmovierecap.git'
  );
  const [branch, setBranch] = useState('main');
  const [commitMessage, setCommitMessage] = useState(
    'feat: RecapMM Studio — English to Myanmar Movie Recap & Smart Sync Web Platform'
  );
  const [githubToken, setGithubToken] = useState('');
  const [statusInfo, setStatusInfo] = useState<GitStatusInfo | null>(null);
  const [isPushing, setIsPushing] = useState(false);
  const [pushSuccessMsg, setPushSuccessMsg] = useState<string | null>(null);
  const [pushErrorMsg, setPushErrorMsg] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    fetch('/api/github/status')
      .then((r) => r.json())
      .then((data) => {
        if (data && data.branch) {
          setStatusInfo(data);
          if (data.remoteUrl) setRepoUrl(data.remoteUrl);
        }
      })
      .catch(() => {});
  }, [isOpen]);

  if (!isOpen) return null;

  const cliCommands = `git init
git branch -M main
git remote add origin https://github.com/thetkomaung9/myanmarmovierecap.git
git add .
git commit -m "feat: RecapMM Studio English to Myanmar Movie Recap"
git push -u origin main`;

  const handleCopyCli = () => {
    navigator.clipboard.writeText(cliCommands);
    setCopiedCmd(true);
    setTimeout(() => setCopiedCmd(false), 2000);
  };

  const handleDirectPush = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isPushing) return;
    setIsPushing(true);
    setPushSuccessMsg(null);
    setPushErrorMsg(null);

    try {
      const res = await fetch('/api/github/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          githubToken,
          repoUrl,
          branch,
          commitMessage,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to push to GitHub');
      }
      setPushSuccessMsg(
        `Successfully pushed branch "${branch}" to ${repoUrl}`
      );
      setGithubToken('');
    } catch (err: unknown) {
      setPushErrorMsg(
        err instanceof Error ? err.message : 'Git push failed'
      );
    } finally {
      setIsPushing(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4">
      <div className="w-full max-w-2xl studio-panel rounded-lg overflow-hidden shadow-[0_12px_32px_rgba(0,0,0,0.55)]">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-[#2C2F34] bg-[#17181B]">
          <div className="flex items-center gap-2.5">
            <GitBranch className="w-4 h-4 text-[#E8833A]" strokeWidth={1.75} />
            <div>
              <h2 className="text-[14px] font-semibold text-[#E8E9EB]">
                GitHub repository sync
              </h2>
              <p className="text-xs text-[#9A9EA6] font-mono-tabular">
                {repoUrl}
              </p>
            </div>
          </div>

          <button
            onClick={onClose}
            className="studio-btn-ghost p-1 cursor-pointer"
            aria-label="Close"
          >
            <X className="w-4 h-4" strokeWidth={1.75} />
          </button>
        </div>

        <div className="p-5 space-y-5 max-h-[80vh] overflow-y-auto">
          {/* Local Git Status Card */}
          <div className="studio-raised rounded-lg p-3.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-[#3FB37F] font-medium flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4" strokeWidth={1.75} />
                <span>Local repository initialized</span>
              </span>
              <a
                href="https://github.com/thetkomaung9/myanmarmovierecap"
                target="_blank"
                rel="noreferrer"
                className="text-[#E8833A] hover:underline flex items-center gap-1 font-mono-tabular"
              >
                <span>thetkomaung9/myanmarmovierecap</span>
                <ExternalLink className="w-3 h-3" strokeWidth={1.75} />
              </a>
            </div>

            {statusInfo && (
              <div className="text-xs font-mono-tabular text-[#9A9EA6] space-y-1 pt-1">
                <div>Branch: {statusInfo.branch}</div>
                <div>Latest commit: {statusInfo.latestCommit}</div>
                <div>Remote: {statusInfo.remoteUrl}</div>
                <div>Tracked files: {statusInfo.trackedFileCount}</div>
              </div>
            )}
          </div>

          {/* Method 1: Direct Push from Server using GitHub Personal Access Token */}
          <form onSubmit={handleDirectPush} className="space-y-3.5">
            <div className="space-y-1">
              <h3 className="text-[13px] font-semibold text-[#E8E9EB]">
                Direct push
              </h3>
              <p className="text-xs text-[#9A9EA6]">
                Enter a GitHub personal access token with write access to push directly. The token is used for this push only and is not saved.
              </p>
            </div>

            {pushErrorMsg && (
              <div className="studio-panel border-l-[3px] border-l-[#E5534B] p-3 text-xs text-[#E8E9EB] font-mono-tabular whitespace-pre-wrap">
                {pushErrorMsg}
              </div>
            )}

            {pushSuccessMsg && (
              <div className="studio-panel border-l-[3px] border-l-[#3FB37F] p-3 text-xs text-[#3FB37F] flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" strokeWidth={1.75} />
                <span>{pushSuccessMsg}</span>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2">
                <label className="block text-xs text-[#9A9EA6] mb-1">
                  Repository URL
                </label>
                <input
                  type="text"
                  value={repoUrl}
                  onChange={(e) => setRepoUrl(e.target.value)}
                  className="studio-input w-full px-3 py-2 text-xs font-mono-tabular"
                />
              </div>
              <div>
                <label className="block text-xs text-[#9A9EA6] mb-1">
                  Target branch
                </label>
                <input
                  type="text"
                  value={branch}
                  onChange={(e) => setBranch(e.target.value)}
                  className="studio-input w-full px-3 py-2 text-xs font-mono-tabular"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs text-[#9A9EA6] mb-1">
                Personal access token (ghp_... or github_pat_...)
              </label>
              <input
                type="password"
                value={githubToken}
                onChange={(e) => setGithubToken(e.target.value)}
                placeholder="ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
                className="studio-input w-full px-3 py-2 text-xs font-mono-tabular"
              />
            </div>

            <button
              type="submit"
              disabled={isPushing}
              className="studio-btn-primary w-full py-2 px-4 text-xs flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
            >
              {isPushing ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.75} />
                  <span>Pushing changes...</span>
                </>
              ) : (
                <>
                  <Upload className="w-4 h-4" strokeWidth={1.75} />
                  <span>Push to repository</span>
                </>
              )}
            </button>
          </form>

          {/* Method 2: AI Studio Toolbar / Local CLI */}
          <div className="pt-4 border-t border-[#2C2F34] space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-[13px] font-semibold text-[#E8E9EB] flex items-center gap-2">
                <Terminal className="w-4 h-4 text-[#E8833A]" strokeWidth={1.75} />
                <span>Download archive or push via CLI</span>
              </h3>
              <div className="flex items-center gap-2">
                <a
                  href="/api/github/archive"
                  download="myanmarmovierecap-source.tar.gz"
                  className="studio-btn-secondary px-2.5 py-1 text-xs flex items-center gap-1.5 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5 text-[#E8833A]" strokeWidth={1.75} />
                  <span>Download .tar.gz</span>
                </a>
                <button
                  type="button"
                  onClick={handleCopyCli}
                  className="studio-btn-secondary px-2.5 py-1 text-xs flex items-center gap-1.5 cursor-pointer"
                >
                  {copiedCmd ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-[#3FB37F]" strokeWidth={1.75} />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" strokeWidth={1.75} />
                      <span>Copy commands</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            <pre className="p-3.5 rounded-md bg-[#0F1012] border border-[#2C2F34] text-xs font-mono-tabular text-[#9A9EA6] overflow-x-auto leading-relaxed">
              {cliCommands}
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
};
