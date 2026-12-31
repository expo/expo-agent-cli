import { buildSnapshotExpression, buildTapExpression, buildTreeExpression } from '../expression';
import { diffSnapshots } from '../verifyDiff';
import type { RuntimeTapJson, RuntimeTreeJson } from '../types';
import { against, type FiberSpec } from './fiberTree';

// @ref llp/0018-interaction-commands.rfc.md §A tap on a switch toggles it — dogfood N2-38.
describe('a tap on a switch', () => {
  /** A React Native `Switch` over its host view: iOS puts the state in `value`, Android in `on`. */
  function switchSpec(props: Record<string, unknown>, host: 'ios' | 'android' = 'ios'): FiberSpec {
    const state = props.value === true;
    return {
      name: 'Switch',
      props: { testID: 'reminders', ...props },
      children: [
        host === 'ios'
          ? { name: 'RCTSwitch', props: { testID: 'reminders', value: state } }
          : { name: 'AndroidSwitch', host: true, props: { testID: 'reminders', on: state } },
      ],
    };
  }

  /** An app component that takes `onValueChange` too, and gives it to the switch in a new shape. */
  const inWrapper = (control: FiberSpec): FiberSpec => ({
    name: 'SettingRow',
    props: { testID: 'reminders', onValueChange: () => {} },
    children: [control],
  });

  /** An app component whose own boolean `value` is not the state of the control in it. */
  const inHideRow = (control: FiberSpec): FiberSpec => ({
    name: 'HideRow',
    props: { testID: 'reminders', value: true },
    children: [control],
  });
  const calls: string[] = [];
  beforeEach(() => {
    calls.length = 0;
  });
  const inPressable = (control: FiberSpec): FiberSpec => ({
    name: 'Pressable',
    props: { onPress: () => calls.push('row'), onLongPress: () => calls.push('row') },
    children: [control],
  });

  interface SwitchCase {
    shape: string;
    props?: Record<string, unknown>;
    host?: 'ios' | 'android';
    around?: (control: FiberSpec) => FiberSpec;
    call: string;
    toggledTo: boolean | null;
    handlerOn?: string;
  }

  it.each<SwitchCase>([
    { shape: 'off', props: { value: false }, call: 'onValueChange(true)', toggledTo: true },
    { shape: 'on', props: { value: true }, call: 'onValueChange(false)', toggledTo: false },
    {
      shape: 'in a pressable row',
      props: { value: false },
      around: inPressable,
      call: 'onValueChange(true)',
      toggledTo: true,
    },
    {
      shape: 'with its own onPress',
      props: { value: false, onPress: () => calls.push('onPress') },
      call: 'onPress',
      toggledTo: null,
    },
    // React Native shows a switch with no `value` as off, and a touch calls onValueChange(true).
    { shape: 'with no value, iOS', call: 'onValueChange(true)', toggledTo: true },
    {
      shape: 'with no value, Android',
      host: 'android',
      call: 'onValueChange(true)',
      toggledTo: true,
    },
    {
      shape: 'with no value, in a pressable row',
      around: inPressable,
      call: 'onValueChange(true)',
      toggledTo: true,
    },
    {
      shape: 'in a component that has onValueChange and no value',
      props: { value: true },
      around: inWrapper,
      call: 'onValueChange(false)',
      toggledTo: false,
    },
    {
      shape: 'in a component whose own boolean value is a different fact',
      props: { value: false },
      around: inHideRow,
      call: 'onValueChange(true)',
      toggledTo: true,
    },
    {
      shape: 'in a field that gives its callback the field name first',
      props: { value: false },
      around: ({ props, ...control }) => ({
        name: 'SwitchField',
        props: { testID: 'reminders', value: false, onValueChange: () => calls.push('field') },
        children: [{ ...control, props }],
      }),
      call: 'onValueChange(true)',
      toggledTo: true,
    },
    {
      shape: 'whose native view has the function too, and takes the event in onChange',
      host: 'android',
      props: { value: false },
      around: ({ props }) => ({
        name: 'CheckboxField',
        props: { testID: 'reminders', value: false, onValueChange: () => calls.push('field') },
        children: [
          {
            name: 'CheckBox',
            props,
            children: [
              {
                name: 'AndroidCheckBox',
                host: true,
                props: { ...(props as object), on: false, onChange: () => {} },
              },
            ],
          },
        ],
      }),
      call: 'onValueChange(true)',
      toggledTo: true,
      handlerOn: 'AndroidCheckBox',
    },
    {
      shape: 'whose native view takes onValueChange with an event (@expo/ui, SDK 54)',
      around: ({ props }) => {
        const native = {
          testID: 'reminders',
          value: false,
          onValueChange: () => calls.push('native event'),
        };
        return {
          name: 'Switch',
          props: { value: false, ...(props as object) },
          children: [
            {
              name: 'ExpoUI',
              props: native,
              children: [{ name: 'SwitchView', host: true, props: native }],
            },
          ],
        };
      },
      call: 'onValueChange(true)',
      toggledTo: true,
    },
    {
      shape: 'that names its state `checked`, over a toggle with `value`',
      props: { checked: true },
      around: ({ props }) => ({
        name: 'FormSwitch',
        props,
        children: [{ name: 'Toggle', props: { testID: 'reminders', value: true } }],
      }),
      call: 'onValueChange(false)',
      toggledTo: false,
      handlerOn: 'FormSwitch',
    },
  ])(`calls what runtime:tree --testID names: $call on a switch $shape`, (testCase) => {
    const {
      props,
      host,
      around = (control) => control,
      call,
      toggledTo,
      handlerOn = 'Switch',
    } = testCase;
    const tree = around(
      switchSpec(
        { ...props, onValueChange: (next: unknown) => calls.push(`onValueChange(${next})`) },
        host
      )
    );
    const found = {
      handler: toggledTo == null ? 'onPress' : 'onValueChange',
      handlerOn,
      handlerOutsideMatch: false,
    };

    const preview = against<RuntimeTreeJson>(
      tree,
      buildTreeExpression({ full: false, allScreens: true, testID: 'reminders', maxNodes: 200 })
    );
    const answer = against<RuntimeTapJson>(
      tree,
      buildTapExpression({ testID: 'reminders', index: null, allScreens: true, force: false })
    );

    expect(preview.matches).toMatchObject([found]);
    expect(answer).toMatchObject({ called: true, ...found, toggledTo });
    expect(calls).toEqual([call]);
  });

  it(`refuses a Slider, whose value is a number a tap has no argument for`, () => {
    const answer = against<RuntimeTapJson>(
      { name: 'Slider', props: { testID: 'volume', value: 0.4, onValueChange: () => {} } },
      buildTapExpression({ testID: 'volume', index: null, allScreens: true, force: false })
    );

    expect(answer).toMatchObject({ called: false, reason: 'no-handler', toggledTo: null });
  });

  const onValueChange = () => {};
  const slider: FiberSpec = {
    name: 'Slider',
    props: { testID: 'reminders', value: 0.4, onValueChange },
  };

  it.each([
    { shape: 'a switch that is on', tree: switchSpec({ value: true, onValueChange }), value: true },
    {
      shape: 'a switch with no value, Android',
      tree: switchSpec({ onValueChange }, 'android'),
      value: false,
    },
    {
      shape: 'a switch in a component whose own value is a different fact',
      tree: inHideRow(switchSpec({ value: false, onValueChange })),
      value: false,
    },
    {
      shape: 'a checkbox that gives its handler to its native view, in such a component',
      tree: inHideRow({
        name: 'CheckBox',
        props: { testID: 'reminders', value: false, onValueChange },
        children: [
          { name: 'RCTCheckBox', props: { testID: 'reminders', value: false, onValueChange } },
        ],
      }),
      value: false,
    },
    { shape: 'a switch that only shows a state', tree: switchSpec({ value: true }), value: true },
    {
      shape: 'a radio option whose own value is true',
      tree: { name: 'RadioOption', props: { testID: 'reminders', value: true, onPress: () => {} } },
      value: null,
    },
    { shape: 'a slider in a component with a boolean value', tree: inHideRow(slider), value: null },
  ])(`the row of $shape has the value $value, which --verify compares`, ({ tree, value }) => {
    const answer = against<RuntimeTreeJson>(
      { name: 'Root', props: {}, children: [tree] },
      buildSnapshotExpression({ allScreens: true })
    );

    expect(answer.nodes.find((node) => node.testID === 'reminders')).toMatchObject({ value });
  });

  describe('--verify over switches that have no testID', () => {
    const control = (value: boolean): FiberSpec => ({
      name: 'Switch',
      props: { value, onValueChange: () => {} },
    });
    const row = (testID: string, value: boolean): FiberSpec => ({
      name: 'View',
      props: { testID },
      children: [control(value)],
    });
    const diffOf = (before: FiberSpec[], after: FiberSpec[]) => {
      const [first, second] = [before, after].map(
        (children) =>
          against<RuntimeTreeJson>(
            { name: 'Root', props: {}, children },
            buildSnapshotExpression({ allScreens: true })
          ).nodes
      );
      return diffSnapshots(first!, second!, 1000);
    };

    it(`names the row of each switch that changed`, () => {
      const diff = diffOf(
        [row('wifi', false), row('bluetooth', true), row('nfc', false)],
        [row('wifi', true), row('bluetooth', true), row('nfc', true)]
      );

      expect(diff).toMatchObject({ added: [], removed: [], omittedChanges: 0 });
      expect(diff.changedValue).toEqual([
        { key: '@Switch', within: 'wifi', before: false, after: true },
        { key: '@Switch', within: 'nfc', before: false, after: true },
      ]);
    });

    it(`reports two switches that trade values as values, not as a reorder`, () => {
      const diff = diffOf([control(true), control(false)], [control(false), control(true)]);

      expect(diff.reordered).toBe(false);
      expect(diff.changedValue).toEqual([
        { key: '@Switch', within: null, before: true, after: false },
        { key: '@Switch#1', within: null, before: false, after: true },
      ]);
    });

    const labelled = (label: string, value: boolean): FiberSpec[] => [
      { name: 'RCTText', props: { children: label } },
      control(value),
    ];

    it.each([
      {
        change: 'a removed row',
        before: [...labelled('Wi-Fi', true), ...labelled('NFC', false), ...labelled('GPS', false)],
        after: [...labelled('NFC', false), ...labelled('GPS', false)],
        expected: {
          added: [],
          removed: [{ text: 'Wi-Fi' }, { component: 'Switch', value: true }],
          changedValue: [],
          reordered: false,
        },
      },
      {
        change: 'a toggle that shows another row',
        before: labelled('Alerts', false),
        after: [...labelled('Alerts', true), ...labelled('Sound', false)],
        expected: {
          added: [{ text: 'Sound' }, { component: 'Switch', value: false }],
          removed: [],
          changedValue: [{ key: '@Switch', before: false, after: true }],
          reordered: false,
        },
      },
      {
        change: 'a sort',
        before: [...labelled('Wi-Fi', true), ...labelled('NFC', false)],
        after: [...labelled('NFC', false), ...labelled('Wi-Fi', true)],
        expected: { added: [], removed: [], changedValue: [], reordered: true },
      },
    ])(`uses the labels to pair the switches after $change`, ({ before, after, expected }) => {
      expect(diffOf(before, after)).toMatchObject(expected);
    });
  });
});
