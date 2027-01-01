import { CommandPalette } from '@cloudflare/kumo'
import { type ReactNode, useEffect, useMemo, useState } from 'react'

export type Command = { id: string; title: string; hint?: string; icon?: ReactNode; run: () => void }
export type CommandGroup = { id: string; label: string; items: Command[] }

export function Palette({ groups, open, onOpenChange }: { groups: CommandGroup[]; open: boolean; onOpenChange: (open: boolean) => void }) {
  const [search, setSearch] = useState('')
  const setOpen = onOpenChange

  useEffect(() => {
    if (!open) setSearch('')
  }, [open])

  // Every word typed has to appear somewhere in the command, in any order.
  const filtered = useMemo(() => {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean)
    return groups
      .map((group) => ({ ...group, items: group.items.filter((item) => words.every((word) => `${item.title} ${item.hint ?? ''} ${group.label}`.toLowerCase().includes(word))) }))
      .filter((group) => group.items.length)
  }, [groups, search])

  const choose = (item: Command) => {
    setOpen(false)
    item.run()
  }

  return (
    <CommandPalette.Root
      open={open}
      onOpenChange={setOpen}
      items={filtered}
      value={search}
      onValueChange={setSearch}
      itemToStringValue={(group: CommandGroup) => group.label}
      onSelect={(item: Command) => choose(item)}
      getSelectableItems={(list: CommandGroup[]) => list.flatMap((group) => group.items)}
    >
      <CommandPalette.Input placeholder="Search instances and actions" />
      <CommandPalette.List>
        <CommandPalette.Results>
          {(group: CommandGroup) => (
            <CommandPalette.Group key={group.id} items={group.items}>
              <CommandPalette.GroupLabel>{group.label}</CommandPalette.GroupLabel>
              <CommandPalette.Items>
                {(item: Command) => (
                  <CommandPalette.Item key={item.id} value={item} onClick={() => choose(item)}>
                    <span className="flex min-w-0 items-center gap-3">
                      {item.icon && <span className="shrink-0 text-kumo-subtle [&>svg]:size-4">{item.icon}</span>}
                      <span className="truncate">{item.title}</span>
                      {item.hint && <span className="ml-auto shrink-0 text-xs text-kumo-subtle">{item.hint}</span>}
                    </span>
                  </CommandPalette.Item>
                )}
              </CommandPalette.Items>
            </CommandPalette.Group>
          )}
        </CommandPalette.Results>
        <CommandPalette.Empty>Nothing matches</CommandPalette.Empty>
      </CommandPalette.List>
    </CommandPalette.Root>
  )
}
