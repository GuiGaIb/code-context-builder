import * as CollapsiblePrimitive from '@radix-ui/react-collapsible';
import type { ComponentPropsWithoutRef } from 'react';

export const Collapsible = CollapsiblePrimitive.Root;

export function CollapsibleTrigger({
  className = '',
  ...props
}: ComponentPropsWithoutRef<typeof CollapsiblePrimitive.Trigger>) {
  return (
    <CollapsiblePrimitive.Trigger
      className={`ui-collapsible-trigger ${className}`.trim()}
      {...props}
    />
  );
}

export function CollapsibleContent({
  className = '',
  ...props
}: ComponentPropsWithoutRef<typeof CollapsiblePrimitive.Content>) {
  return (
    <CollapsiblePrimitive.Content
      className={`ui-collapsible-content ${className}`.trim()}
      {...props}
    />
  );
}
