package dev.happier.fileactions

import android.view.View

/**
 * Resolves a React view tag once its native view exists.
 *
 * Fabric mounts views from a later Choreographer frame than the JS commit that created them, so a
 * passive effect can hand native code a tag whose view is not mounted yet. Instead of failing, the
 * resolver waits for the next mount that produces the view. A wait ends when the view mounts or the
 * caller cancels it (for example when the input unmounts); there is no timer.
 */
internal class MountedViewResolver(
  private val findView: (tag: Int) -> View?,
  private val subscribeToMounts: (tag: Int, onMount: () -> Unit) -> (() -> Unit),
) {
  private val pending = mutableMapOf<Int, () -> Unit>()

  /** Runs [onMounted] with the view; returns true when it was already mounted and ran synchronously. */
  fun whenMounted(tag: Int, onMounted: (View) -> Unit): Boolean {
    cancel(tag)
    findView(tag)?.let {
      onMounted(it)
      return true
    }
    lateinit var unsubscribe: () -> Unit
    unsubscribe = subscribeToMounts(tag) {
      if (pending[tag] !== unsubscribe) return@subscribeToMounts
      val view = findView(tag) ?: return@subscribeToMounts
      pending.remove(tag)
      unsubscribe()
      onMounted(view)
    }
    pending[tag] = unsubscribe
    return false
  }

  fun cancel(tag: Int) {
    pending.remove(tag)?.invoke()
  }

  fun cancelAll() {
    val waits = pending.values.toList()
    pending.clear()
    waits.forEach { it() }
  }
}
