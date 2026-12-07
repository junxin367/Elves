package com.junxin367.elves;

import android.app.Activity;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.os.SystemClock;

import org.json.JSONObject;

import java.util.List;

/** Lifecycle-aware ambient light subscription; no sensor permission is required. */
final class AmbientLightController implements SensorEventListener {
    interface Listener {
        void update(boolean supported, Float lux);
    }

    // 用户要求抑制单帧归零等瞬时尖峰但不拖慢真实光线变化；仅对 1.2 秒内连续 3 帧取中位数，并在 2 帧窗口下拦住单帧骤降归零。
    private static final int MEDIAN_WINDOW_SIZE = 3;
    private static final long MEDIAN_WINDOW_MS = 1200L;

    private final SensorManager manager;
    private final Sensor sensor;
    private final int sensorCount;
    private final Listener listener;
    private final float[] recentLux = new float[MEDIAN_WINDOW_SIZE];
    private final long[] recentSampleAtMs = new long[MEDIAN_WINDOW_SIZE];
    private int recentCount;
    private int subscriptions;
    private boolean resumed = true;
    private boolean registered;
    private boolean registrationSucceeded;
    private Float lastRawLux;
    private Float lastLux;
    private long lastSampleAtMs = -1;
    private long lastPublishedAtMs;
    private Float lastPublishedLux;

    AmbientLightController(Activity activity, Listener listener) {
        manager = (SensorManager) activity.getSystemService(Activity.SENSOR_SERVICE);
        sensor = manager == null ? null : manager.getDefaultSensor(Sensor.TYPE_LIGHT);
        List<Sensor> sensors = manager == null ? null : manager.getSensorList(Sensor.TYPE_LIGHT);
        sensorCount = sensors == null ? 0 : Math.min(64, sensors.size());
        this.listener = listener;
    }

    synchronized int subscribe() {
        subscriptions++;
        updateRegistration();
        if (sensor == null) listener.update(false, null);
        else if (lastLux != null) listener.update(true, lastLux);
        return subscriptions;
    }

    synchronized int unsubscribe() {
        subscriptions = Math.max(0, subscriptions - 1);
        updateRegistration();
        return subscriptions;
    }

    synchronized void onResume() {
        resumed = true;
        updateRegistration();
    }

    synchronized void onPause() {
        resumed = false;
        recentCount = 0;
        updateRegistration();
    }

    synchronized void clear() {
        subscriptions = 0;
        recentCount = 0;
        updateRegistration();
    }

    private void updateRegistration() {
        boolean needed = subscriptions > 0 && resumed && sensor != null;
        if (needed == registered || manager == null) return;
        // 用户要求先采证；单独保存实际注册结果，保留原有注册、重试和生命周期判断。
        if (needed) registrationSucceeded = manager.registerListener(this, sensor, SensorManager.SENSOR_DELAY_NORMAL);
        else {
            manager.unregisterListener(this);
            registrationSucceeded = false;
        }
        registered = needed;
    }

    synchronized Long sampleAgeMs() {
        return lastSampleAtMs < 0 ? null : Math.max(0, SystemClock.elapsedRealtime() - lastSampleAtMs);
    }

    synchronized JSONObject diagnosticFields() {
        return DiagnosticsPolicy.fields(
            "supported", sensor != null, "registered", registrationSucceeded,
            "visible", resumed, "count", subscriptions, "sensorCount", sensorCount,
            "lux", lastLux == null ? null : lastLux.doubleValue(),
            "rawLux", lastRawLux == null ? null : lastRawLux.doubleValue(),
            "sampleAgeMs", sampleAgeMs()
        );
    }

    private float recordAndFilter(float rawLux, long now) {
        int kept = 0;
        for (int index = 0; index < recentCount; index++) {
            if (now - recentSampleAtMs[index] <= MEDIAN_WINDOW_MS) {
                recentLux[kept] = recentLux[index];
                recentSampleAtMs[kept] = recentSampleAtMs[index];
                kept++;
            }
        }
        if (kept == MEDIAN_WINDOW_SIZE) {
            for (int index = 1; index < MEDIAN_WINDOW_SIZE; index++) {
                recentLux[index - 1] = recentLux[index];
                recentSampleAtMs[index - 1] = recentSampleAtMs[index];
            }
            kept = MEDIAN_WINDOW_SIZE - 1;
        }
        recentLux[kept] = rawLux;
        recentSampleAtMs[kept] = now;
        recentCount = kept + 1;
        if (recentCount == 1) return rawLux;
        if (recentCount == 2) {
            // 仅 2 帧且从明显有光单帧骤降归零时暂保前值，下一帧（约 200ms）确认后再放行 0，过滤偶发单帧跌零毛刺。
            return rawLux == 0f && recentLux[0] >= 2f ? recentLux[0] : rawLux;
        }
        float a = recentLux[0], b = recentLux[1], c = recentLux[2];
        return Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
    }

    @Override public void onSensorChanged(SensorEvent event) {
        if (event == null || event.values == null || event.values.length == 0) return;
        // 仅过滤明确无接触状态；部分机型光感器默认上报 SENSOR_STATUS_UNRELIABLE(0)，不能据此丢弃全部读数。
        if (event.accuracy == SensorManager.SENSOR_STATUS_NO_CONTACT) return;
        float rawLux = event.values[0];
        if (!Float.isFinite(rawLux) || rawLux < 0) return;
        final float lux;
        synchronized (this) {
            lastRawLux = rawLux;
            long now = SystemClock.elapsedRealtime();
            lux = recordAndFilter(rawLux, now);
            lastLux = lux;
            // 记录真实采样时间，节流与缓存回传不能把旧读数记成新采样。
            lastSampleAtMs = now;
            if (lastPublishedLux != null && Math.abs(lastPublishedLux - lux) < 2f && now - lastPublishedAtMs < 2000L)
                return;
            lastPublishedLux = lux;
            lastPublishedAtMs = now;
        }
        listener.update(true, lux);
    }

    @Override public void onAccuracyChanged(Sensor changedSensor, int accuracy) { }
}
