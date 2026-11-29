package dev.happier.fileactions

import android.view.View
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.ConscryptMode
import org.robolectric.annotation.GraphicsMode
import org.robolectric.annotation.SQLiteMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
@GraphicsMode(GraphicsMode.Mode.LEGACY)
@SQLiteMode(SQLiteMode.Mode.LEGACY)
@ConscryptMode(ConscryptMode.Mode.OFF)
class MountedViewResolverTest {
  // Stands in for Fabric's UI manager: a tag resolves only after its mount frame runs.
  private class FakeMounting {
    val views = mutableMapOf<Int, View>()
    val listeners = mutableListOf<() -> Unit>()
    fun find(tag: Int): View? = views[tag]
    fun subscribe(@Suppress("UNUSED_PARAMETER") tag: Int, onMount: () -> Unit): () -> Unit {
      listeners += onMount
      return { listeners -= onMount }
    }
    fun mount(tag: Int, view: View) {
      views[tag] = view
      listeners.toList().forEach { it() }
    }
  }

  private val context = RuntimeEnvironment.getApplication()

  @Test
  fun attachesImmediatelyWhenTheViewIsAlreadyMounted() {
    val mounting = FakeMounting()
    val input = View(context)
    mounting.views[42] = input
    val attached = mutableListOf<View>()
    val resolver = MountedViewResolver(mounting::find, mounting::subscribe)

    assertTrue(resolver.whenMounted(42) { attached += it })
    assertEquals(listOf(input), attached)
    assertTrue(mounting.listeners.isEmpty())
  }

  @Test
  fun waitsForTheMountFrameInsteadOfFailingOnAnUnmountedTag() {
    val mounting = FakeMounting()
    val input = View(context)
    val attached = mutableListOf<View>()
    val resolver = MountedViewResolver(mounting::find, mounting::subscribe)

    assertFalse(resolver.whenMounted(42) { attached += it })
    mounting.mount(7, View(context))
    assertTrue(attached.isEmpty())
    mounting.mount(42, input)
    mounting.mount(8, View(context))

    assertEquals(listOf(input), attached)
    assertTrue(mounting.listeners.isEmpty())
  }

  @Test
  fun cancellingBeforeTheMountNeverAttaches() {
    val mounting = FakeMounting()
    val attached = mutableListOf<View>()
    val resolver = MountedViewResolver(mounting::find, mounting::subscribe)

    resolver.whenMounted(42) { attached += it }
    resolver.cancel(42)
    mounting.mount(42, View(context))

    assertTrue(attached.isEmpty())
    assertTrue(mounting.listeners.isEmpty())
  }
}
