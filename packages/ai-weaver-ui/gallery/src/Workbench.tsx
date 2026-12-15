import { useMemo, useState } from "react";
import {
  Avatar,
  Button,
  EMPTY_FILTER_STATE,
  FilterBar,
  ListDetailLayout,
  WorkbenchList,
  applyFilterState,
  densityView,
  useCardDensity,
  useUiLocale,
  useViewportTier,
  type FilterField,
  type FilterState,
  type ListDetailMode,
  type StatusTone,
} from "../../src/react/index.js";
import { STATUS_LABELS, type Pair, type SampleDataset, type SampleItem } from "./data.js";
import { EditDrawer, SampleDetail, type DrawerState } from "./SampleDetail.js";
import { formatUpdated, useT, type FrameStart } from "./settings.js";

const STATUS_ORDER: StatusTone[] = ["error", "waiting", "working", "ok", "idle"];

interface WorkbenchProps {
  dataset: SampleDataset;
  start: FrameStart;
  notify: (text: string) => void;
}

export function Workbench({ dataset, start, notify }: WorkbenchProps) {
  const t = useT();
  const locale = useUiLocale();
  const tier = useViewportTier();
  const mine = start.tab === dataset.id;
  const [items, setItems] = useState<SampleItem[]>(dataset.items);
  const [filter, setFilter] = useState<FilterState>(() => ({
    ...EMPTY_FILTER_STATE,
    sort: "recent",
    ...(mine && start.filters
      ? { query: "", values: { tags: [dataset.items[0]?.tags[0] ?? ""], status: ["ok"] } }
      : {}),
  }));
  const [mode, setMode] = useState<ListDetailMode>((mine && start.view) || dataset.defaultView || "split");
  const [mobileView, setMobileView] = useState<"list" | "detail">(mine && start.view === "detail" ? "detail" : "list");
  const [selectedId, setSelectedId] = useState<string | null>((mine && start.select) || dataset.items[0]?.id || null);
  const [flipped, setFlipped] = useState<string | null>(mine ? start.flip ?? null : null);
  const [drawer, setDrawer] = useState<DrawerState>(null);
  // On phones the visible view is the mobile one; density follows what is on screen.
  const view: ListDetailMode = tier === "mobile" ? mobileView : mode;
  const { density, setDensity } = useCardDensity(
    view,
    undefined,
    mine && start.density ? { [densityView(start.view ?? mode)]: start.density } : {},
  );

  const label = (map: Record<string, Pair>, key: string) => (map[key] ? t(map[key]) : key);
  const update = (id: string, patch: (item: SampleItem) => Partial<SampleItem>) =>
    setItems((list) => list.map((item) => (item.id === id ? { ...item, ...patch(item) } : item)));

  const fields = useMemo<FilterField[]>(() => {
    const count = (pick: (item: SampleItem) => string[]) => {
      const map = new Map<string, number>();
      for (const item of items) for (const key of pick(item)) map.set(key, (map.get(key) ?? 0) + 1);
      return map;
    };
    const statuses = count((item) => [item.status]);
    const tags = count((item) => item.tags);
    const kinds = count((item) => [item.kind]);
    const sources = count((item) => [item.source]);
    return [
      {
        id: "status",
        label: t(["状态", "Status"]),
        quick: true,
        options: STATUS_ORDER.filter((tone) => statuses.has(tone)).map((tone) => ({
          value: tone, label: t(STATUS_LABELS[tone]), count: statuses.get(tone),
        })),
      },
      {
        id: "kind",
        label: t(dataset.kindLabel),
        options: Object.keys(dataset.kinds).map((key) => ({ value: key, label: label(dataset.kinds, key), count: kinds.get(key) ?? 0 })),
      },
      {
        id: "tags",
        label: t(["标签", "Tags"]),
        multiple: true,
        options: [...tags.entries()].sort((a, b) => b[1] - a[1]).map(([tag, n]) => ({ value: tag, label: tag, count: n })),
      },
      {
        id: "source",
        label: t(dataset.sourceLabel),
        options: Object.keys(dataset.sources).map((key) => ({ value: key, label: label(dataset.sources, key), count: sources.get(key) ?? 0 })),
      },
    ];
  }, [items, dataset, locale]);

  const sorts = [
    { value: "recent", label: t(["最近更新", "Recently updated"]) },
    { value: "name", label: t(["名称", "Name"]) },
    { value: "status", label: t(["状态", "Status"]) },
  ];

  const filtered = applyFilterState(items, filter, {
    search: (item) => [item.name, item.summary[0], item.summary[1], item.address, ...item.tags],
    fields: {
      status: (item) => item.status,
      kind: (item) => item.kind,
      tags: (item) => item.tags,
      source: (item) => item.source,
    },
    sorters: {
      recent: (a, b) => b.updated.localeCompare(a.updated),
      name: (a, b) => a.name.localeCompare(b.name, locale),
      status: (a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status),
    },
  });

  const selected = items.find((item) => item.id === selectedId) ?? null;

  const open = (item: SampleItem) => {
    setSelectedId(item.id);
    if (mode === "list") setMode("split");
    setMobileView("detail");
  };

  const toneFor = (item: SampleItem) => (item.status === "error" ? "seal" : item.status === "idle" ? "ink" : "gold");

  return (
    <div className="gallery-workbench">
      <ListDetailLayout
        workbench
        splitShare={dataset.market ? 36 : 32}
        listTitle={t(dataset.listTitle)}
        listCount={filtered.length === items.length ? items.length : `${filtered.length}/${items.length}`}
        listActions={
          <Button size="small" variant="primary" onClick={() => setDrawer({ kind: "create" })}>
            {dataset.market ? t(["上架", "Publish"]) : t(["新建", "New"])}
          </Button>
        }
        listToolbar={
          <FilterBar
            state={filter}
            onChange={setFilter}
            fields={fields}
            sorts={sorts}
            resultCount={filtered.length}
            density={density}
            onDensityChange={setDensity}
            searchPlaceholder={t(["搜索名称、简介、标签…", "Search name, summary, tags…"])}
          />
        }
        list={
          <WorkbenchList
            items={filtered}
            getKey={(item) => item.id}
            selectedKey={selectedId}
            density={density}
            flippedKey={flipped}
            onFlippedChange={setFlipped}
            onOpen={open}
            card={(item) => ({
              title: item.name,
              leading: <Avatar name={item.name} size="s" tone={toneFor(item)} />,
              meta: `${label(dataset.kinds, item.kind)} · ${label(dataset.sources, item.source)}${item.metrics[0] ? ` · ${item.metrics[0][2]}` : ""}`,
              status: { tone: item.status, label: t(STATUS_LABELS[item.status]) },
              badge: item.isDefault ? t(["默认", "Default"]) : dataset.market && item.source === "official" ? t(["官方", "Official"]) : undefined,
              summary: t(item.summary),
              tags: item.tags,
              metrics: item.metrics.map(([zh, en, value]) => ({ label: t([zh, en]), value })),
              updated: `${t(["更新于", "Updated"])} ${formatUpdated(item.updated, locale)}`,
              footer: dataset.market ? (
                <Button
                  size="small"
                  variant={item.installed ? "quiet" : "primary"}
                  onClick={() => {
                    update(item.id, (cur) => ({ installed: !cur.installed }));
                    notify(`${item.installed ? t(["已卸载", "Uninstalled"]) : t(["已安装", "Installed"])} · ${item.name}`);
                  }}
                >
                  {item.installed ? `✓ ${t(["已安装", "Installed"])}` : t(["安装", "Install"])}
                </Button>
              ) : undefined,
            })}
          />
        }
        detailSwapKey={selected?.id ?? "empty"}
        detail={
          <SampleDetail
            dataset={dataset}
            item={selected}
            onEdit={(item) => setDrawer({ kind: "edit", item })}
            onBack={tier === "mobile" ? () => setMobileView("list") : mode === "detail" ? () => setMode("split") : undefined}
          />
        }
        mode={mode}
        onModeChange={setMode}
        mobileView={mobileView}
      />
      <EditDrawer
        dataset={dataset}
        state={drawer}
        onClose={() => setDrawer(null)}
        onSave={(draft) => {
          if (drawer?.kind === "edit") update(draft.id, () => draft);
          else {
            setItems((list) => [draft, ...list]);
            setSelectedId(draft.id);
          }
          setDrawer(null);
          notify(`${t(["已保存", "Saved"])} · ${draft.name}`);
        }}
      />
    </div>
  );
}
