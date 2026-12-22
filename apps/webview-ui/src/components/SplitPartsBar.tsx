import { useState } from 'react';
import { BYTES_PER_KB } from '@ccb/core/fileInspector';
import { formatByteSize } from '@ccb/core/format';
import type { AutoPackStrategy } from '@ccb/core/partAutoPacker';
import { Badge } from './ui/Badge';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './ui/DropdownMenu';
import { Tabs, TabsList, TabsTrigger } from './ui/Tabs';
import { Tooltip } from './ui/Tooltip';

export interface SplitPartSummary {
  id: string;
  title: string;
  preamble: string;
  pinned?: boolean;
  fileCount: number;
  docBytes: number;
}

interface SplitPartsBarProps {
  parts: readonly SplitPartSummary[];
  activePartId: string;
  targetPartMaxKB: number;
  canAutoPack: boolean;
  autoPackBlockedReason?: string;
  onSelectPart: (partId: string) => void;
  onAddPart: () => void;
  onAutoPack: (strategy: AutoPackStrategy) => void;
  onTogglePinPart: (partId: string) => void;
  onUpdatePart: (
    partId: string,
    patch: { title?: string; preamble?: string },
  ) => void;
  onDeletePart: (partId: string) => void;
}

export function SplitPartsBar(props: SplitPartsBarProps) {
  const [noteOpen, setNoteOpen] = useState(false);
  const activePart =
    props.parts.find((part) => part.id === props.activePartId) ??
    props.parts[0];
  const targetMaxBytes = props.targetPartMaxKB * BYTES_PER_KB;
  const showPreamble =
    noteOpen || (activePart?.preamble.trim().length ?? 0) > 0;
  const autoPackTooltip =
    props.autoPackBlockedReason ??
    `Automatically group selected files into parts under ${props.targetPartMaxKB} KB`;

  return (
    <section className="split-parts-bar" aria-label="Split context parts">
      <div className="split-parts-row">
        <Tabs value={activePart?.id ?? ''} onValueChange={props.onSelectPart}>
          <TabsList aria-label="Parts">
            {props.parts.map((part, index) => {
              const overBudget = part.docBytes > targetMaxBytes;
              return (
                <TabsTrigger
                  key={part.id}
                  value={part.id}
                  className={overBudget ? 'is-over-budget' : ''}
                >
                  <span>
                    {part.pinned ? (
                      <span
                        className="codicon codicon-pinned part-tab-pin-icon"
                        title="Pinned (preserved during Auto-Pack)"
                        aria-hidden="true"
                      />
                    ) : null}
                    {index + 1}.{' '}
                    {part.title.trim() !== '' ? part.title : part.id}
                  </span>
                  <Badge tone={overBudget ? 'warning' : 'neutral'}>
                    {formatByteSize(part.docBytes)} / {props.targetPartMaxKB} KB
                  </Badge>
                </TabsTrigger>
              );
            })}
          </TabsList>
        </Tabs>

        <Tooltip content="Add an empty split part">
          <button type="button" onClick={props.onAddPart}>
            + Add Part
          </button>
        </Tooltip>

        <Tooltip content={autoPackTooltip}>
          <div className="auto-pack-split-btn">
            <button
              type="button"
              disabled={!props.canAutoPack}
              title={autoPackTooltip}
              onClick={() => props.onAutoPack('directory')}
            >
              Auto-Pack ({props.targetPartMaxKB} KB)
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="auto-pack-options"
                  aria-label="Auto-Pack options"
                  disabled={!props.canAutoPack}
                >
                  <span
                    className="codicon codicon-chevron-down"
                    aria-hidden="true"
                  />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  disabled={!props.canAutoPack}
                  onSelect={() => props.onAutoPack('directory')}
                >
                  <span className="auto-pack-menu-copy">
                    <span>
                      Auto-Pack by Directory ({props.targetPartMaxKB} KB)
                    </span>
                    <span className="auto-pack-menu-hint">
                      Group files by folder hierarchy
                    </span>
                  </span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!props.canAutoPack}
                  onSelect={() => props.onAutoPack('feature')}
                >
                  <span className="auto-pack-menu-copy">
                    <span>
                      Auto-Pack by Feature & Imports ({props.targetPartMaxKB}{' '}
                      KB)
                    </span>
                    <span className="auto-pack-menu-hint">
                      Keep imports and matching .test/.spec files together
                    </span>
                  </span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </Tooltip>
      </div>

      {activePart !== undefined ? (
        <>
          <div className="split-parts-meta">
            <input
              className="split-part-title-input"
              aria-label="Active part title"
              placeholder="Part title"
              value={activePart.title}
              onChange={(event) =>
                props.onUpdatePart(activePart.id, { title: event.target.value })
              }
            />
            <button
              type="button"
              className="part-pin-toggle"
              aria-pressed={Boolean(activePart.pinned)}
              aria-label={activePart.pinned ? 'Unpin part' : 'Pin part'}
              title={
                activePart.pinned
                  ? 'Unpin part (allow Auto-Pack to repack these files)'
                  : 'Pin part (preserve verbatim during Auto-Pack)'
              }
              onClick={() => props.onTogglePinPart(activePart.id)}
            >
              <span
                className={`codicon ${activePart.pinned ? 'codicon-pinned' : 'codicon-pin'}`}
                aria-hidden="true"
              />
            </button>
            <button
              type="button"
              className="linkish"
              onClick={() => setNoteOpen((open) => !open)}
            >
              {showPreamble ? 'Hide Part Preamble' : '+ Part Preamble'}
            </button>
            <button
              type="button"
              disabled={props.parts.length <= 1}
              title={
                props.parts.length <= 1
                  ? 'At least one part is required in split mode'
                  : 'Delete this part and move its files to an adjacent part'
              }
              onClick={() => props.onDeletePart(activePart.id)}
            >
              Delete Part
            </button>
          </div>

          {showPreamble ? (
            <textarea
              className="split-part-preamble"
              aria-label="Active part preamble"
              rows={2}
              placeholder="Optional preamble for this part..."
              value={activePart.preamble}
              onChange={(event) =>
                props.onUpdatePart(activePart.id, {
                  preamble: event.target.value,
                })
              }
            />
          ) : null}
        </>
      ) : null}
    </section>
  );
}
