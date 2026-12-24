// Synced from desktop/agent by build-agent.js --sync-android. Edit it there.
package com.beyondzero.onspot.desk;

import android.annotation.SuppressLint;
import android.app.ActivityManager;
import android.content.ComponentName;

import org.json.JSONArray;
import org.json.JSONObject;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.List;

/**
 * Running apps ("tasks") and what can be done with them: list per display, bring to front, close,
 * and move to another display. Uses the activity task service, which the shell user may drive.
 */
@SuppressLint({"NewApi", "PrivateApi", "DiscouragedPrivateApi"})
final class Tasks {
    private static final int ACTIVITY_TYPE_HOME = 2, ACTIVITY_TYPE_RECENTS = 3;
    private static Object service;

    private Tasks() {}

    private static synchronized Object service() throws Exception {
        if (service == null) service = Class.forName("android.app.ActivityTaskManager").getMethod("getService").invoke(null);
        return service;
    }

    private static Method method(String name) throws Exception {
        for (Method m : service().getClass().getMethods()) if (m.getName().equals(name)) return m;
        throw new NoSuchMethodException(name);
    }

    private static Object field(Object o, String name) {
        try {
            Field f = findField(o.getClass(), name);
            f.setAccessible(true);
            return f.get(o);
        } catch (Exception e) {
            return null;
        }
    }

    private static Field findField(Class<?> c, String name) throws NoSuchFieldException {
        for (Class<?> k = c; k != null; k = k.getSuperclass()) {
            try { return k.getDeclaredField(name); } catch (NoSuchFieldException ignored) { }
        }
        throw new NoSuchFieldException(name);
    }

    /** All app tasks (not the launcher or recents), newest first. */
    @SuppressWarnings("unchecked")
    static JSONArray list() throws Exception {
        Method getTasks = method("getTasks");
        Object[] args;
        switch (getTasks.getParameterTypes().length) {
            case 1: args = new Object[]{100}; break;
            case 3: args = new Object[]{100, false, false}; break;
            default: args = new Object[]{100, false, false, -1}; break; // -1 = every display
        }
        List<ActivityManager.RunningTaskInfo> tasks = (List<ActivityManager.RunningTaskInfo>) getTasks.invoke(service(), args);
        JSONArray out = new JSONArray();
        for (ActivityManager.RunningTaskInfo t : tasks) {
            ComponentName top = t.topActivity != null ? t.topActivity : t.baseActivity;
            if (top == null) continue;
            Object type = field(t, "topActivityType");
            if (type instanceof Integer && ((Integer) type == ACTIVITY_TYPE_HOME || (Integer) type == ACTIVITY_TYPE_RECENTS)) continue;
            Object display = field(t, "displayId");
            Object visible = field(t, "isVisible");
            JSONObject o = new JSONObject()
                    .put("task", t.id)
                    .put("pkg", top.getPackageName())
                    .put("activity", top.getClassName())
                    .put("display", display instanceof Integer ? (Integer) display : 0)
                    .put("visible", visible instanceof Boolean && (Boolean) visible);
            out.put(o);
        }
        return out;
    }

    static void front(int taskId) throws Exception {
        method("startActivityFromRecents").invoke(service(), taskId, null);
    }

    static void close(int taskId) throws Exception {
        method("removeTask").invoke(service(), taskId);
    }

    static void move(int taskId, int displayId) throws Exception {
        Method m;
        try { m = method("moveRootTaskToDisplay"); } catch (NoSuchMethodException e) { m = method("moveStackToDisplay"); }
        m.invoke(service(), taskId, displayId);
    }
}
