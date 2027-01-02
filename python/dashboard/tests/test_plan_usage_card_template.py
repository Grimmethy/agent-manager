import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
TEMPLATE = os.path.join(HERE, '..', 'templates', 'plan_usage_card.html')


def read_template():
    with open(TEMPLATE, encoding='utf-8') as f:
        return f.read()


class PlanUsageCardTemplateTest(unittest.TestCase):
    def test_single_column_card_capped_at_375px(self):
        text = read_template()
        self.assertIn('max-width: 375px', text)
        self.assertIn('flex-direction: column', text)

    def test_shows_every_required_label(self):
        text = read_template()
        for label in ['Five-hour', 'Weekly', 'Resets', 'Burn rate',
                      'Projected time to full', 'By model',
                      'no usage data', 'live update unavailable']:
            self.assertIn(label, text)

    def test_eventsource_on_stream_and_no_timers(self):
        text = read_template()
        self.assertIn('new EventSource(', text)
        self.assertNotIn('setInterval', text)
        self.assertNotIn('setTimeout', text)

    def test_message_handler_rebuilds_card_content(self):
        text = read_template()
        self.assertIn('source.onmessage', text)
        self.assertIn('while (card.firstChild) card.removeChild(card.firstChild);', text)


if __name__ == '__main__':
    unittest.main()
