import { useEffect, useState } from "react";
import {
  Button,
  DetailBar,
  Drawer,
  EmptyState,
  FactList,
  Field,
  PageSection,
  PaperSelect,
  PropList,
  StatusBadge,
  TagList,
  useUiLocale,
} from "../../src/react/index.js";
import { STATUS_LABELS, type Pair, type SampleDataset, type SampleItem } from "./data.js";
import { formatUpdated, useT } from "./settings.js";

export type DrawerState = { kind: "create" } | { kind: "edit"; item: SampleItem } | null;

interface DetailProps {
  dataset: SampleDataset;
  item: SampleItem | null;
  onEdit: (item: SampleItem) => void;
  onBack?: () => void;
}

export function SampleDetail({ dataset, item, onEdit, onBack }: DetailProps) {
  const t = useT();
  const locale = useUiLocale();
  if (!item) {
    return <EmptyState center title={t(["选一张卡片", "Pick a card"])} text={t(["从左侧选择条目查看详情。", "Choose an entry on the left to see details."])} />;
  }
  const label = (map: Record<string, Pair>, key: string) => (map[key] ? t(map[key]) : key);
  return (
    <div className="gallery-detail">
      <DetailBar
        title={item.name}
        onBack={onBack}
        backLabel={t(["返回列表", "Back to list"])}
        actions={
          <Button size="small" onClick={() => onEdit(item)}>
            {t(["编辑", "Edit"])}
          </Button>
        }
      />
      <div className="sp-page gallery-detail-body">
        <p className="gallery-detail-summary">{t(item.summary)}</p>
        <PageSection title={t(["概览", "Overview"])} index={1}>
          <PropList
            items={[
              { label: t(dataset.kindLabel), value: label(dataset.kinds, item.kind) },
              { label: t(dataset.sourceLabel), value: label(dataset.sources, item.source) },
              { label: t(["状态", "Status"]), value: <StatusBadge tone={item.status}>{t(STATUS_LABELS[item.status])}</StatusBadge> },
              { label: t(["地址", "Address"]), value: item.address, mono: true },
              { label: t(["标签", "Tags"]), value: <TagList tags={item.tags} /> },
              { label: t(["更新于", "Updated"]), value: formatUpdated(item.updated, locale) },
            ]}
          />
        </PageSection>
        <PageSection title={t(["读数", "Readings"])} index={2}>
          <FactList items={item.metrics.map(([zh, en, value]) => ({ label: t([zh, en]), value, mono: true }))} />
        </PageSection>
      </div>
    </div>
  );
}

interface DrawerProps {
  dataset: SampleDataset;
  state: DrawerState;
  onClose: () => void;
  onSave: (item: SampleItem) => void;
}

function blank(dataset: SampleDataset): SampleItem {
  return {
    id: `${dataset.id}-${Date.now().toString(36)}`,
    name: "",
    kind: Object.keys(dataset.kinds)[0] ?? "",
    source: Object.keys(dataset.sources)[0] ?? "",
    status: "waiting",
    tags: [],
    summary: ["", ""],
    metrics: [],
    updated: new Date().toISOString(),
    enabled: true,
    address: "",
  };
}

export function EditDrawer({ dataset, state, onClose, onSave }: DrawerProps) {
  const t = useT();
  const [draft, setDraft] = useState<SampleItem>(() => blank(dataset));
  const [tags, setTags] = useState("");

  useEffect(() => {
    if (!state) return;
    const next = state.kind === "edit" ? state.item : blank(dataset);
    setDraft(next);
    setTags(next.tags.join(", "));
  }, [state, dataset]);

  const options = (map: Record<string, Pair>) =>
    Object.entries(map).map(([value, pair]) => ({ value, label: t(pair) }));
  const summary = t(draft.summary);
  const setSummary = (text: string) =>
    setDraft((cur) => ({ ...cur, summary: [text, text] }));

  return (
    <Drawer
      open={state !== null}
      onClose={onClose}
      form
      eyebrow={t(dataset.listTitle)}
      title={state?.kind === "edit" ? t(["编辑条目", "Edit entry"]) : t(["新建条目", "New entry"])}
    >
      <form
        className="sp-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!draft.name.trim()) return;
          onSave({
            ...draft,
            name: draft.name.trim(),
            tags: tags.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean),
            updated: new Date().toISOString(),
          });
        }}
      >
        <Field label={t(["名称", "Name"])} htmlFor="gallery-name" required>
          <input
            id="gallery-name"
            className="sp-input"
            value={draft.name}
            autoFocus
            onChange={(event) => setDraft((cur) => ({ ...cur, name: event.target.value }))}
          />
        </Field>
        <div className="sp-form-row">
          <Field label={t(dataset.kindLabel)}>
            <PaperSelect
              label={t(dataset.kindLabel)}
              hideLabel
              allowEmpty={false}
              options={options(dataset.kinds)}
              values={[draft.kind]}
              onChange={(values) => setDraft((cur) => ({ ...cur, kind: values[0] ?? cur.kind }))}
            />
          </Field>
          <Field label={t(dataset.sourceLabel)}>
            <PaperSelect
              label={t(dataset.sourceLabel)}
              hideLabel
              allowEmpty={false}
              options={options(dataset.sources)}
              values={[draft.source]}
              onChange={(values) => setDraft((cur) => ({ ...cur, source: values[0] ?? cur.source }))}
            />
          </Field>
        </div>
        <Field label={t(["标签（逗号分隔）", "Tags (comma separated)"])} htmlFor="gallery-tags">
          <input id="gallery-tags" className="sp-input" value={tags} onChange={(event) => setTags(event.target.value)} />
        </Field>
        <Field label={t(["简介", "Summary"])} htmlFor="gallery-summary">
          <textarea id="gallery-summary" className="sp-textarea" value={summary} onChange={(event) => setSummary(event.target.value)} />
        </Field>
        <div className="sp-form-actions">
          <Button onClick={onClose}>{t(["取消", "Cancel"])}</Button>
          <Button type="submit" variant="primary" disabled={!draft.name.trim()}>
            {t(["保存", "Save"])}
          </Button>
        </div>
      </form>
    </Drawer>
  );
}
