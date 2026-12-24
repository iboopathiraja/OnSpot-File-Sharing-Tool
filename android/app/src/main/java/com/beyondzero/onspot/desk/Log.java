// Synced from desktop/agent by build-agent.js --sync-android. Edit it there.
package com.beyondzero.onspot.desk;

/** The PC reads the agent's stdout line by line; lines starting with "ONSPOT-DESK" are status. */
final class Log {
    private Log() {}
    static synchronized void status(String s) { System.out.println("ONSPOT-DESK " + s); System.out.flush(); }
    static synchronized void i(String s) { System.out.println("I " + s); System.out.flush(); }
    static synchronized void w(String s) { System.out.println("W " + s); System.out.flush(); }

    /** The real error behind reflection wrappers, for readable logs and messages. */
    static Throwable cause(Throwable t) {
        while ((t instanceof java.lang.reflect.InvocationTargetException || t instanceof java.lang.reflect.UndeclaredThrowableException) && t.getCause() != null) t = t.getCause();
        return t;
    }
}
