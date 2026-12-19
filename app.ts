import Homey from 'homey';

class Intesis extends Homey.App {

  /**
   * onInit is called when the app is initialized.
   */
  async onInit(): Promise<void> {
    this.log('Intesis has been initialized');
  }

}

export = Intesis;
