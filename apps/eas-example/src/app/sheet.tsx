import { router } from 'expo-router';
import { Pressable, StyleSheet, Text } from 'react-native';

export default function SheetScreen() {
  return (
    <Pressable
      testID="close-sheet"
      role="button"
      style={styles.button}
      onPress={() => router.back()}
    >
      <Text>Close the sheet</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    padding: 48,
    alignItems: 'center',
  },
});
