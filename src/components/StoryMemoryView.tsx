import React, { useState } from 'react';
import {
  Film,
  Plus,
  Trash2,
} from 'lucide-react';
import { MovieRecapProject } from '../data/recapCatalog';
import { StoryContextMemory } from '../utils/smartSyncEngine';
import {
  extractApiErrorPayload,
  extractRateLimitUrl,
  fetchWithProgress,
} from '../utils/streamApiCall';

interface StoryMemoryViewProps {
  project: MovieRecapProject;
  onUpdateProject: (updated: MovieRecapProject) => void;
}

const MEMORY_SECTIONS: Array<{
  key: keyof StoryContextMemory;
  title: string;
  subtitle: string;
  placeholder: string;
}> = [
  {
    key: 'characters',
    title: '01. Characters & Cast Roles',
    subtitle: 'Exact English names paired with Burmese narrator roles',
    placeholder: 'e.g. Elena Rostova (Chief Engineer / အင်ဂျင်နီယာချုပ် အယ်လီနာ)',
  },
  {
    key: 'name_consistency',
    title: '02. Burmese Pronoun & Name Consistency Rules',
    subtitle: 'Locked Burmese transliterations, honorifics, and kinship pronouns',
    placeholder: 'e.g. Elena -> အယ်လီနာ (Pronoun: သူမ)',
  },
  {
    key: 'relationships',
    title: '03. Character Relationships & Kinship',
    subtitle: 'Ensures Burmese kinship terms (အစ်ကို, ညီမ, ဆရာ) remain consistent across batches',
    placeholder: 'e.g. Elena is Commander Marcus’s former protégé',
  },
  {
    key: 'places',
    title: '04. Locations & Settings',
    subtitle: 'Key story settings preserved across all 40-unit translation batches',
    placeholder: 'e.g. Astraea Orbital Station (အက်စ်ထရီယာ အာကာသစခန်း)',
  },
  {
    key: 'terms',
    title: '05. Domain Terminology & Key Objects',
    subtitle: 'Recurring sci-fi, legal, or mystery objects translated consistently',
    placeholder: 'e.g. Temporal Fracture (အချိန်ကွဲကြောင်း)',
  },
  {
    key: 'plot_state',
    title: '06. Chronological Plot State Memory',
    subtitle: 'Compact chronological progression updated after each transcript chunk',
    placeholder: 'e.g. Day 412: Elena unlocks Marcus’s flight helmet recorder',
  },
  {
    key: 'unresolved',
    title: '07. Unresolved Mysteries & Hooks',
    subtitle: 'Open plot threads held in memory for later episodes',
    placeholder: 'e.g. Whether cutting power to the Chronos Core erases the colony',
  },
];

export const StoryMemoryView: React.FC<StoryMemoryViewProps> = ({
  project,
  onUpdateProject,
}) => {
  const [newInputs, setNewInputs] = useState<Record<string, string>>({});
  const [isRebuilding, setIsRebuilding] = useState(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [statusRateLimitUrl, setStatusRateLimitUrl] = useState<string | null>(null);

  const handleAddEntry = (sectionKey: keyof StoryContextMemory) => {
    const val = (newInputs[sectionKey] || '').trim();
    if (!val) return;
    const nextMemory: StoryContextMemory = {
      ...project.storyContext,
      [sectionKey]: [...project.storyContext[sectionKey], val],
    };
    onUpdateProject({ ...project, storyContext: nextMemory });
    setNewInputs((prev) => ({ ...prev, [sectionKey]: '' }));
  };

  const handleRemoveEntry = (
    sectionKey: keyof StoryContextMemory,
    index: number
  ) => {
    const nextList = project.storyContext[sectionKey].filter((_, i) => i !== index);
    onUpdateProject({
      ...project,
      storyContext: {
        ...project.storyContext,
        [sectionKey]: nextList,
      },
    });
  };

  const handleRebuildContextWithGemini = async () => {
    if (isRebuilding) return;
    setIsRebuilding(true);
    setStatusNote(null);
    setStatusRateLimitUrl(null);
    try {
      const data = await fetchWithProgress<{ memory?: StoryContextMemory }>(
        '/api/recap/story-context',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            movieTitle: project.englishTitle,
            units: project.units,
            existingMemory: project.storyContext,
          }),
        },
        (msg) => setStatusNote(msg)
      );
      if (data.memory) {
        onUpdateProject({
          ...project,
          storyContext: data.memory,
        });
        setStatusNote(
          'Story Context Memory successfully updated from transcript via Gemini.'
        );
      }
    } catch (err: unknown) {
      const payload = extractApiErrorPayload(err);
      const msg = err instanceof Error ? err.message : 'Story Context update failed';
      setStatusNote(typeof payload?.error === 'string' ? payload.error : msg);
      setStatusRateLimitUrl(extractRateLimitUrl(payload, msg) || null);
    } finally {
      setIsRebuilding(false);
    }
  };

  return (
    <div className="max-w-[1400px] mx-auto px-3 sm:px-6 py-6 sm:py-8 space-y-6">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-[#2C2F34] pb-5">
        <div>
          <div className="text-xs text-[#9A9EA6] font-mono-tabular">
            Story memory · {project.englishTitle}
          </div>
          <h1 className="text-xl font-semibold text-[#E8E9EB] font-myanmar mt-0.5">
            {project.myanmarTitle} · Story memory
          </h1>
          <p className="text-xs text-[#9A9EA6] mt-1 max-w-2xl">
            Consistent character names, Burmese kinship pronouns, locations, and plot continuity across translation batches.
          </p>
        </div>

        <button
          onClick={handleRebuildContextWithGemini}
          disabled={isRebuilding}
          className="studio-btn-primary px-4 py-2 text-xs flex items-center gap-2 self-start md:self-auto whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
        >
          <Film className="w-4 h-4" strokeWidth={1.75} />
          <span>
            {isRebuilding
              ? 'Extracting story memory...'
              : 'Rebuild story memory'}
          </span>
        </button>
      </div>

      {statusNote && (
        <div className="studio-panel border-l-[3px] border-l-[#E8833A] px-4 py-3 text-xs text-[#E8E9EB] space-y-1">
          <div>{statusNote}</div>
          {statusRateLimitUrl && (
            <a
              href={statusRateLimitUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-block font-medium text-[#E8833A] hover:text-[#F0954F] underline"
            >
              Check free tier quota limits
            </a>
          )}
        </div>
      )}

      {/* 7-Pillar Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {MEMORY_SECTIONS.map((sec) => {
          const items = project.storyContext[sec.key] || [];
          return (
            <div
              key={sec.key}
              className="studio-panel p-4 flex flex-col justify-between space-y-3"
            >
              <div className="space-y-3">
                <div>
                  <h2 className="text-[13px] font-semibold text-[#E8E9EB]">
                    {sec.title}
                  </h2>
                  <p className="text-xs text-[#9A9EA6] mt-0.5">{sec.subtitle}</p>
                </div>

                <div className="space-y-1.5">
                  {items.length === 0 ? (
                    <div className="text-xs text-[#6B7079] py-2">
                      No entries added yet.
                    </div>
                  ) : (
                    items.map((entry, idx) => (
                      <div
                        key={idx}
                        className="flex items-start justify-between gap-3 bg-[#0F1012] border border-[#2C2F34] rounded-md px-3 py-2 text-xs text-[#E8E9EB] font-myanmar"
                      >
                        <span className="leading-relaxed">{entry}</span>
                        <button
                          onClick={() => handleRemoveEntry(sec.key, idx)}
                          className="text-[#6B7079] hover:text-[#E5534B] shrink-0 mt-0.5 cursor-pointer"
                          title="Remove entry"
                        >
                          <Trash2 className="w-3.5 h-3.5" strokeWidth={1.75} />
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>

              {/* Add Entry Input */}
              <div className="flex items-center gap-2 pt-2.5 border-t border-[#2C2F34]">
                <input
                  type="text"
                  value={newInputs[sec.key] || ''}
                  onChange={(e) =>
                    setNewInputs((prev) => ({ ...prev, [sec.key]: e.target.value }))
                  }
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleAddEntry(sec.key);
                  }}
                  placeholder={sec.placeholder}
                  className="studio-input flex-1 min-w-0 px-3 py-1.5 text-xs font-myanmar"
                />
                <button
                  onClick={() => handleAddEntry(sec.key)}
                  className="px-3 py-1.5 bg-[#1F2125] hover:bg-[#E8833A] border border-[#2C2F34] rounded-md text-xs font-medium text-[#E8E9EB] hover:text-[#120E0B] flex items-center gap-1 shrink-0 cursor-pointer transition-colors"
                >
                  <Plus className="w-3.5 h-3.5" strokeWidth={1.75} />
                  <span>Add</span>
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
