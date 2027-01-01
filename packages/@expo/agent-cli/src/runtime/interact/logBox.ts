// @ref llp/0018-interaction-commands.rfc.md §What covers the app
/** One line of a log can have kilobytes. `runtime:errors` prints the whole log. */
const MAX_LINE = 300;

/**
 * In-app JavaScript that tells LogBox from the app, for the prelude of `expression.ts`, which has
 * `hook`, `propsOf` and `walkSubtree`. React Native and `@expo/log-box` give the views of LogBox the
 * same props. It declares `roots`, `errorOverlay` and `appMounted` for the rest of the prelude.
 */
export const LOG_BOX_PRELUDE = `
  /** The props that React Native gives to each view of LogBox: the inspector and the toasts. */
  function logBoxPropsOf(f) {
    var p = propsOf(f);
    var isLogBox = p && Array.isArray(p.logs) && typeof p.selectedLogIndex === 'number';
    return isLogBox && 'isDisabled' in p ? p : null;
  }
  /** React Native renders LogBox as a second root, and marks the container of that root. */
  function isLogBoxRoot(r) {
    for (var f = r.current; f; f = f.child) {
      var p = propsOf(f);
      if (p && 'internal_excludeLogBox' in p) return p.internal_excludeLogBox === true;
    }
    return false;
  }
  function firstLineOf(log) {
    var content = String((log.message && log.message.content) || '');
    var line = (content.match(/\\S.*/) || ['(no message)'])[0];
    return line.length > ${MAX_LINE} ? line.slice(0, ${MAX_LINE}) + '…' : line;
  }
  /** The toast of the last error, as one row with its words. The buttons of a toast are not the app's. */
  function errorToastOf(logBox) {
    if (logBox.isDisabled || logBox.selectedLogIndex >= 0) return null;
    var errors = logBox.logs.filter(function (log) {
      return log.level === 'error' || log.level === 'fatal';
    });
    if (errors.length === 0) return null;
    return {
      elementType: { displayName: 'LogBox' },
      memoizedProps: { role: 'alert', children: firstLineOf(errors[errors.length - 1]) }
    };
  }

  /** The roots of the app, and the first line of the log that LogBox shows in front of them. */
  var roots = [];
  var errorOverlay = null;
  // SDK 54 with react-native-gesture-handler also has the legacy renderer, which can be the first.
  hook.renderers.forEach(function (renderer, id) {
    hook.getFiberRoots(id).forEach(function (r) {
      if (!isLogBoxRoot(r)) { roots.push(r); return; }
      walkSubtree(r.current, function (f) {
        var p = logBoxPropsOf(f);
        var log = p && p.logs[p.selectedLogIndex];
        if (log) errorOverlay = firstLineOf(log);
      });
    });
  });
  var appMounted = roots.length > 0;
`;
