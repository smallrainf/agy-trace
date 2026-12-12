import React, { useState } from "react";
import type { AppSettings } from "../types";

interface SettingsProps {
  settings: AppSettings;
  onSave: (patch: Partial<AppSettings>) => Promise<void>;
  onReset: () => Promise<void>;
  onClose: () => void;
}

export const SettingsModal: React.FC<SettingsProps> = ({
  settings,
  onSave,
  onReset,
  onClose,
}) => {
  const [bombTokens, setBombTokens] = useState(settings.thresholds.contextBombTokens);
  const [bombRatio, setBombRatio] = useState(Math.round(settings.thresholds.contextBombRatio * 100));
  const [cacheGap, setCacheGap] = useState(settings.thresholds.cacheMissMaxGapSec);
  const [cacheInput, setCacheInput] = useState(settings.thresholds.cacheMissMinNewInput);
  const [dupOverlap, setDupOverlap] = useState(
    Math.round(settings.thresholds.duplicateOverlapRatio * 100),
  );
  const [redactDefault, setRedactDefault] = useState(settings.export.redactByDefault);
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    setSaving(true);
    await onSave({
      thresholds: {
        ...settings.thresholds,
        contextBombTokens: Number(bombTokens) || 8000,
        contextBombRatio: Math.max(0.01, Math.min(1, (Number(bombRatio) || 15) / 100)),
        cacheMissMaxGapSec: Number(cacheGap) || 180,
        cacheMissMinNewInput: Number(cacheInput) || 16000,
        duplicateOverlapRatio: Math.max(0.1, Math.min(1, (Number(dupOverlap) || 60) / 100)),
      },
      export: {
        ...settings.export,
        redactByDefault: redactDefault,
      },
    });
    setSaving(false);
    onClose();
  };

  return (
    <div className="pt-modal-backdrop" onClick={onClose}>
      <div
        className="pt-modal-card"
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="pt-row">
          <strong style={{ fontSize: "var(--fs-card-title)", fontWeight: "var(--agy-fw-semibold)" }}>
            诊断阈值与偏好设置
          </strong>
          <button
            type="button"
            className="agy-btn agy-btn-ghost"
            style={{ width: 30, padding: 0 }}
            aria-label="关闭"
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div className="pt-divide-list">
          <div className="pt-setting-row">
            <div>
              <div className="pt-setting-title">单次暴涨阈值 (tokens)</div>
              <div className="pt-setting-desc">单次工具调用归因增量超过此值即标记 Context Bomb</div>
            </div>
            <input
              className="pt-input"
              type="number"
              value={bombTokens}
              onChange={(e) => setBombTokens(Number(e.target.value))}
            />
          </div>

          <div className="pt-setting-row">
            <div>
              <div className="pt-setting-title">单次暴涨占上下文比例 (%)</div>
              <div className="pt-setting-desc">单次增量占总上下文超过此比例（且 ≥ 2,000 tok）触发告警</div>
            </div>
            <input
              className="pt-input"
              type="number"
              value={bombRatio}
              onChange={(e) => setBombRatio(Number(e.target.value))}
            />
          </div>

          <div className="pt-setting-row">
            <div>
              <div className="pt-setting-title">缓存雪崩短间隔窗口 (秒)</div>
              <div className="pt-setting-desc">两步间隔在此时间以内突发缓存骤降才判定为异常掉缓存</div>
            </div>
            <input
              className="pt-input"
              type="number"
              value={cacheGap}
              onChange={(e) => setCacheGap(Number(e.target.value))}
            />
          </div>

          <div className="pt-setting-row">
            <div>
              <div className="pt-setting-title">缓存雪崩最低未命中输入 (tokens)</div>
              <div className="pt-setting-desc">单步新增未命中输入不低于此值才计入缓存雪崩告警</div>
            </div>
            <input
              className="pt-input"
              type="number"
              value={cacheInput}
              onChange={(e) => setCacheInput(Number(e.target.value))}
            />
          </div>

          <div className="pt-setting-row">
            <div>
              <div className="pt-setting-title">重复读取行区间重叠阈值 (%)</div>
              <div className="pt-setting-desc">同文件未修改期间重复读取重叠率达到此值即标记重复读取</div>
            </div>
            <input
              className="pt-input"
              type="number"
              value={dupOverlap}
              onChange={(e) => setDupOverlap(Number(e.target.value))}
            />
          </div>

          <div className="pt-setting-row">
            <div>
              <div className="pt-setting-title">导出报告默认脱敏</div>
              <div className="pt-setting-desc">打开导出弹窗时默认隐藏本机路径、API Key 与认证 Token</div>
            </div>
            <label className="switch">
              <input
                type="checkbox"
                checked={redactDefault}
                onChange={(e) => setRedactDefault(e.target.checked)}
              />
              <span className="switch-track" />
            </label>
          </div>
        </div>

        <div className="pt-row" style={{ paddingTop: 2 }}>
          <button
            type="button"
            className="agy-btn"
            onClick={async () => {
              await onReset();
              onClose();
            }}
          >
            恢复推荐默认值
          </button>
          <div className="pt-toolbar">
            <button type="button" className="agy-btn" onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="agy-btn agy-btn-primary"
              disabled={saving}
              onClick={handleSave}
            >
              {saving ? "保存中…" : "保存并重新分析"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
