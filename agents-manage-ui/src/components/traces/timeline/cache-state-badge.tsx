'use client';

import { Check, Database } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';

const CACHE_HIT = {
  state: 'HIT',
  variant: 'success',
  Icon: Check,
  label: 'HIT',
  ariaLabel: 'Cache hit',
  tooltip: 'Input tokens served from provider cache',
} as const;

const CACHE_WRITTEN = {
  state: 'WRITTEN',
  variant: 'code',
  Icon: Database,
  label: 'Cache written',
  ariaLabel: 'Cache written',
  tooltip: 'Input tokens written to provider cache',
} as const;

interface CacheStateBadgeProps {
  readTokens?: number;
  writeTokens?: number;
  className?: string;
}

export function CacheStateBadge({
  readTokens = 0,
  writeTokens = 0,
  className,
}: CacheStateBadgeProps) {
  const config = readTokens > 0 ? CACHE_HIT : writeTokens > 0 ? CACHE_WRITTEN : null;
  if (!config) return null;

  const counts = `${readTokens.toLocaleString()} read / ${writeTokens.toLocaleString()} write`;

  return (
    <TooltipProvider delayDuration={0}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Badge
            variant={config.variant}
            className={className}
            tabIndex={0}
            aria-label={`${config.ariaLabel}. ${config.tooltip} (${counts})`}
            data-cache-state={config.state}
          >
            <config.Icon aria-hidden="true" />
            {config.label}
          </Badge>
        </TooltipTrigger>
        <TooltipContent>
          <div>{config.tooltip}</div>
          <div className="mt-0.5 font-mono text-xs opacity-80">{counts}</div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
