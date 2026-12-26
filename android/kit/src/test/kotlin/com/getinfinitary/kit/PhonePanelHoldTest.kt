package com.getinfinitary.kit

import com.getinfinitary.kit.PhonePanelHold.Due
import com.getinfinitary.kit.PhonePanelStops.Sight
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The phone app "gets the phone hot really quickly" with no animation on screen: every update from the computer woke
 * every panel page nobody saw. A page out of sight is handed nothing then, and once it shows it has missed nothing
 * (docs/ios.md, "Panels"). The iPhone's `PhonePanelHoldTests` runs the same cases.
 */
class PhonePanelHoldTest {
    private enum class Event { Hide, Decide, Say, Show, Push, Reload, Lose, Reach, Turn }

    /** A panel's page and the computer it follows, each change there counted, driven as the panels model drives a page. */
    private class Phone(val acts: Boolean) {
        private val hold = PhonePanelHold()
        private var sight = Sight.InView
        private var said = false
        private var inReach = true
        private var computer = 0
        private var page = 0
        /** The computer came back in reach and no turn or change of sight has come since. */
        private var owed = false
        var wrong: String? = null
            private set

        private val hears get() = PhonePanelHold.hears(sight, said)

        private fun catchUp() {
            owed = false
            when (val due = hold.take(hears, acts, inReach)) {
                Due.Nothing -> Unit
                Due.Reread -> {
                    if (!inReach) wrong = "read again out of reach"
                    page = computer
                }
                is Due.Pushes -> due.list.forEach(::hear)
            }
        }

        private fun hear(push: PhonePanelPush) {
            val change = push.payload.jsonPrimitive.int
            if (change == page + 1) page += 1 else if (!owed) wrong = "heard change $change after $page"
        }

        /** Whether the event could happen; false leaves the phone as it was. */
        fun take(event: Event): Boolean {
            val before = page
            when (event) {
                Event.Hide, Event.Decide, Event.Show -> {
                    val next = when (event) { Event.Hide -> Sight.Hidden; Event.Decide -> Sight.Deciding; else -> Sight.InView }
                    if (next == sight || next == Sight.Deciding && !acts) return false
                    sight = next
                    catchUp()
                }
                Event.Say -> {
                    if (!acts || said || sight == Sight.Hidden) return false
                    said = true
                }
                Event.Push -> {
                    if (!inReach) return false
                    computer += 1
                    val push = PhonePanelPush("inf:tasks", JsonPrimitive(computer))
                    if (hears) hear(push) else hold.miss(listOf(push), keep = acts)
                }
                Event.Reload -> {
                    if (!inReach) return false
                    computer += 1
                    hold.missReload()
                    if (hears) catchUp()
                }
                Event.Lose, Event.Reach -> {
                    if (inReach == (event == Event.Reach)) return false
                    inReach = event == Event.Reach
                    owed = inReach
                }
                Event.Turn -> catchUp()
            }
            // Seen, or running for its own code to say whether it shows: every other page is one nobody sees.
            val live = sight == Sight.InView || sight == Sight.Deciding && !said
            if (live && inReach && !owed && page != computer) wrong = "shows $page of $computer changes"
            if (acts && event == Event.Turn && inReach && page != computer) wrong = "out of sight past its turn with $page of $computer changes"
            if (!live && !acts && page != before) wrong = "woken out of sight"
            if (!live && event == Event.Push && page != before) wrong = "woken out of sight by an update"
            return true
        }
    }

    private fun walk(acts: Boolean) {
        var orders = 0
        fun go(past: List<Event>) {
            if (past.size == 7) return
            for (event in Event.entries) {
                // The rule's object cannot be copied, so each order starts a new one from the first event.
                val phone = Phone(acts)
                for (step in past) phone.take(step)
                if (!phone.take(event)) continue
                orders += 1
                phone.wrong?.let { throw AssertionError("${past + event}: $it") }
                go(past + event)
            }
        }
        go(emptyList())
        assertTrue("The walk stopped short, after $orders orders", orders > 20_000)
    }

    @Test fun aPanelThatShowsHasMissedNothingInAnyOrderOfUpToSevenEvents() = walk(acts = false)

    @Test fun aPanelThatActsOutOfSightHasMissedNothingInAnyOrderOfUpToSevenEvents() = walk(acts = true)
}
